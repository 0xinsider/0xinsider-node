/**
 * Standalone 0xinsider API V1 client.
 *
 * Ported from the app's original repo-owned client (`web/src/lib/api-client`,
 * removed in #9060; this package is now the sole client implementation). The
 * `API_CLIENT_OPERATIONS` table below IS the contract surface:
 * `scripts/check-sdk-openapi-drift.mjs` asserts it equals the set of operations
 * with a `200` response in `web/public/api/v1/openapi.json`, so this package
 * cannot silently diverge from the spec. That enforcement used to be a vitest
 * suite, which the repository does not run -- the table shipped three
 * operations short before #9687 replaced it with the runnable script, and
 * #11894 deleted the suite.
 *
 * Differences from the retired app client (intentional):
 *  - No `@/lib/api-contracts` import; the operation table is inlined so the
 *    package has zero workspace coupling.
 *  - Errors throw the typed subclass hierarchy in `errors.ts` (the app client
 *    threw a single `OxinsiderApiError`).
 *  - Extra typed convenience methods for list/candle/webhook-event/stream
 *    surfaces and a typed `Grade` enum.
 */

import { createHash } from "node:crypto";

import { errorFromResponse, ExportIntegrityError, OxinsiderApiError,
  InvalidResponseError,
  RequestTimeoutError,
  ResponseBodyReadError,
} from "./errors.js";
import {
  MAX_TIMER_DELAY_MS,
  RETRY_AFTER_CEILING_MS,
  retryAfterSeconds,
  sleepUnlessAborted,
} from "./retry.js";
import type {
  ExecutionModeKind,
  OperationBody,
  OperationData,
  OperationPath,
  OperationQuery,
  OperationResponse,
  PickOfTheDay,
  ResponseMeta,
  EdgeHunterBoardResponse,
  EdgeHunterSignalsResponse,
  EdgeHunterObservationsResponse,
  TraderExportArtifactManifest,
  WhaleDatasetArtifactManifest,
} from "./schema.js";

/**
 * The envelope `meta` as THIS client hands it to a caller: everything the
 * contract declares (`ResponseMeta`), plus `etag`.
 *
 * `etag` is a client-side addition, not a contract field. The server sends it
 * as an `ETag` response HEADER and never in the body, so the OpenAPI document
 * is right not to declare it; this client lifts it into `meta` so a caller can
 * echo it on a conditional re-request without reaching for the raw headers
 * (#14278 -- the hand-written `ResponseMeta` carried `etag` inline, which read
 * as though the server sent it).
 */
export type ClientResponseMeta = ResponseMeta & {
  /** Lifted from the `ETag` response header by this client. */
  etag?: string;
  /**
   * `true` when the response carried `X-Oxi-Sandbox: true`, which every
   * response of the sandbox server does and no production response does.
   * Lifted from the header by this client (#16138); absent otherwise.
   */
  sandbox?: true;
  /**
   * HTTP status of the success response, set by this client (#16137).
   * `201` on `registerAgent`, `202` on a `submitTraderExport` that queued a
   * new job or `createWebhookVerificationAttempt` admission, `200` on reads.
   */
  status?: number;
  /** Unknown query names reported by the server in compatibility mode. */
  queryIgnored?: string;
  /** Normalized query names and values the server actually applied. */
  effectiveQuery?: string;
  /**
   * Applied query names whose value matched nothing the server serves, so an
   * empty page reflects that filter, not a quiet catalog (`X-Query-Unmatched`,
   * #33373): `sport` on `listGames` when the bucket is not served.
   */
  queryUnmatched?: string;
};


export type ApiClientMethod = "GET" | "POST" | "PATCH" | "DELETE";

/** Whether an operation requires the `oxi_sk_*` Bearer key. */
export type AuthMode = "none" | "bearer";

/**
 * How an operation carries its success body, which decides the method that
 * can read it (#16137). Before this, every row was assumed to answer the
 * JSON envelope, so `call()` parsed Markdown as JSON and then rejected it as
 * a bad 200.
 *
 *  - `envelope` (the default, and every row that omits `kind`): a JSON
 *    `{ object, data, meta }` body -> `call()` and `list()`.
 *  - `text`: a `text/*` body -> `text()`. The two `context.md` reads.
 *  - `jsonrpc`: a JSON-RPC 2.0 response, or an empty `202` for a
 *    notification -> `mcp()`. `POST /api/v1/mcp`.
 *  - `sse`: an open-ended `text/event-stream` -> `streamFeed()` and the
 *    other consumers in `stream.ts`. Buffering one with `call()` or `text()`
 *    would never return, so both refuse it.
 *
 * `scripts/check-sdk-openapi-drift.mjs` derives the same kind from each
 * operation's documented success media type and schema and fails on a row
 * that disagrees, so a route that changes shape cannot keep a stale kind.
 */
export type ResponseKind = "envelope" | "text" | "jsonrpc" | "sse";

export interface ApiClientOperation {
  readonly method: ApiClientMethod;
  readonly path: string;
  readonly operationId: string;
  readonly auth: AuthMode;
  /** How the success body is carried; absent means `"envelope"`. */
  readonly kind?: ResponseKind;
}

/**
 * A published operation whose success is a REDIRECT, so it has no success
 * body and cannot go through `call()` (#16137). Declared here rather than
 * omitted in silence: the drift check requires every redirect-only spec
 * operation to appear in `REDIRECT_OPERATIONS` with the method that follows
 * it, so "the SDK cannot do this" is never the same as "nobody noticed".
 */
export interface ApiRedirectOperation {
  readonly method: ApiClientMethod;
  readonly path: string;
  readonly operationId: string;
  readonly auth: AuthMode;
  /** The documented redirect status. */
  readonly status: number;
  /** How a caller reaches it through this package. */
  readonly handledBy: string;
}

/** A published operation this client deliberately does not wrap. */
export interface ApiUnsupportedOperation {
  readonly method: ApiClientMethod;
  readonly path: string;
  readonly operationId: string;
  /** Why there is no method, and what to use instead. */
  readonly reason: string;
}

/**
 * The full V1 operation table. One row per OpenAPI operation with a
 * documented 2xx, which since #16137 includes the `201`-only
 * `registerAgent`; `kind` says which method reads its body. Kept in lockstep
 * with `web/public/api/v1/openapi.json` by
 * `scripts/check-sdk-openapi-drift.mjs`, which also checks every row's kind
 * against the spec. Do not add a row without a matching spec operation, and
 * do not remove a spec operation without removing its row. A redirect-only
 * operation belongs in `REDIRECT_OPERATIONS` below, not here, and a
 * deprecated alias this client no longer wraps belongs in
 * `UNSUPPORTED_OPERATIONS` (#29350).
 */
export const API_CLIENT_OPERATIONS = [
  {
    method: "GET",
    path: "/api/v1/combos/fills",
    operationId: "listComboFills",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/combos/summary",
    operationId: "getCombosSummary",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/combos/{condition_id}",
    operationId: "getCombo",
    auth: "bearer",
  },
  { method: "POST", path: "/api/v1/datasets/whale-trades", operationId: "submitWhaleDataset", auth: "bearer" },
  { method: "GET", path: "/api/v1/datasets/whale-trades/{job_id}", operationId: "getWhaleDatasetStatus", auth: "bearer" },
  { method: "POST", path: "/api/v1/datasets/whale-trades/{job_id}/cancel", operationId: "cancelWhaleDataset", auth: "bearer" },

  { method: "GET", path: "/api/v1/me", operationId: "getAccountIdentity", auth: "bearer" },
  {
    method: "GET",
    path: "/api/v1",
    operationId: "getApiDiscovery",
    auth: "none",
  },
  {
    method: "GET",
    path: "/api/v1/trader/{address}",
    operationId: "getTrader",
    auth: "bearer",
  },
  {
    method: "POST",
    path: "/api/v1/traders/batch",
    operationId: "batchGetTraders",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/trader/{address}/position-timeline",
    operationId: "getPositionTimeline",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/traders/{trader}/position-timeline",
    operationId: "getPositionTimelineById",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/positions",
    operationId: "listPositions",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/large-positions",
    operationId: "listLargePositions",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/trader/{address}/pnl",
    operationId: "getTraderPnl",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/trader/{address}/categories",
    operationId: "getTraderCategoryRecords",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/trader/{address}/grade-at",
    operationId: "getTraderGradeAt",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/traders/grade-at",
    operationId: "listTradersGradeAt",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/trader/{address}/clv",
    operationId: "getTraderClv",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/trader/{address}/copy-test",
    operationId: "getTraderCopyTest",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/trader/{address}/markets",
    operationId: "getTraderMarkets",
    auth: "bearer",
  },
  // Pre-existing op-table drift (surfaced by test/drift.test.ts, #6915): these
  // 200-returning openapi operations were never mirrored into the client table.
  // Added so the table stays contract-complete against the checked-in spec. All
  // inherit the global `bearerAuth` security (no per-op `security: []` override,
  // and none are in the backend public-path allowlist), so auth is "bearer".
  // The drift check intentionally excludes the redirect-only routes (openapi-spec
  // redirect + export/download, no 200 response), so they are NOT added here.
  {
    method: "GET",
    path: "/api/v1/trader/{address}/context",
    operationId: "getTraderContext",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/trader/{address}/context.md",
    operationId: "getTraderContextMarkdown",
    auth: "bearer",
    kind: "text",
  },
  {
    method: "POST",
    path: "/api/v1/trader/{address}/export",
    operationId: "submitTraderExport",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/trader/{address}/export/status",
    operationId: "getTraderExportStatus",
    auth: "bearer",
  },
  {
    method: "POST",
    path: "/api/v1/trader/{address}/export/cancel",
    operationId: "cancelTraderExport",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/leaderboard/trending",
    operationId: "listTrendingWallets",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/leaderboard/leagues",
    operationId: "listLeaderboardLeagues",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/leaderboard/sports/{sport}",
    operationId: "getSportLeaderboard",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/leaderboard/categories",
    operationId: "listCategoryLeaders",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/leaderboard/categories/{slug}",
    operationId: "getCategoryLeaderboard",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/edge-hunter",
    operationId: "getEdgeHunter",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/games",
    operationId: "listGames",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/futures",
    operationId: "listFutures",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/games/{event_slug}",
    operationId: "getGame",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/games/{event_slug}/markets",
    operationId: "listGameMarkets",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/props",
    operationId: "listProps",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/fair-price",
    operationId: "getFairPrice",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/fees/quote",
    operationId: "getFeeQuote",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/markets/settled",
    operationId: "listSettledMarkets",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/games/{event_slug}/sharp-money",
    operationId: "getGameSharpMoney",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/games/{event_slug}/trades",
    operationId: "listGameTrades",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/games/{event_slug}/holders",
    operationId: "getGameHolders",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/large-trades",
    operationId: "listLargeTrades",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/large-trades/history",
    operationId: "listLargeTradeHistory",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/large-trades/{id}/counterparties/executions",
    operationId: "listLargeTradeCounterpartyExecutions",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/large-trades/{id}/counterparties/executions/{execution_id}/makers",
    operationId: "listLargeTradeCounterpartyMakers",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/large-trades/{id}",
    operationId: "getLargeTrade",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/content/search",
    operationId: "searchContent",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/leaderboard",
    operationId: "listLeaderboard",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/markets/search",
    operationId: "searchMarkets",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/markets/explore",
    operationId: "exploreMarkets",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/markets/sharp-money-flows",
    operationId: "listSharpMoneyFlows",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/coverage",
    operationId: "getCoverage",
    auth: "none",
  },
  {
    method: "GET",
    path: "/api/v1/market/{condition_id}/holders",
    operationId: "getMarketHolders",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/market/{condition_id}/top-holders",
    operationId: "getMarketTopHolders",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/market/{condition_id}/flow",
    operationId: "getMarketFlow",
    auth: "bearer",
  },
  {
    method: "POST",
    path: "/api/v1/markets/flow/batch",
    operationId: "batchGetMarketFlow",
    auth: "bearer",
  },
  {
    method: "POST",
    path: "/api/v1/markets/close/batch",
    operationId: "batchGetMarketClose",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/market/{condition_id}/snapshot",
    operationId: "getMarketSnapshot",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/market/{condition_id}/context.md",
    operationId: "getMarketContextMarkdown",
    auth: "bearer",
    kind: "text",
  },
  {
    method: "GET",
    path: "/api/v1/market/{condition_id}/candles",
    operationId: "getMarketCandles",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/market/{condition_id}/close",
    operationId: "getMarketClose",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/tools/clv",
    operationId: "getClv",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/market/{condition_id}/wallets-in-out",
    operationId: "getMarketWalletsInOut",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/market/{condition_id}/trades",
    operationId: "listMarketTrades",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/market/{condition_id}/price-moves",
    operationId: "listMarketPriceMoves",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/price-moves",
    operationId: "listPriceMoves",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/suspicious-trades",
    operationId: "listSuspiciousTrades",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/suspicious-trades/{id}",
    operationId: "getSuspiciousTrade",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/events/feed/since",
    operationId: "getEventReplaySince",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/stream",
    operationId: "getStream",
    auth: "bearer",
    kind: "sse",
  },
  {
    method: "GET",
    path: "/api/v1/webhooks",
    operationId: "listWebhooks",
    auth: "bearer",
  },
  {
    method: "POST",
    path: "/api/v1/webhooks",
    operationId: "createWebhook",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/webhooks/{id}",
    operationId: "getWebhook",
    auth: "bearer",
  },
  {
    method: "PATCH",
    path: "/api/v1/webhooks/{id}",
    operationId: "updateWebhook",
    auth: "bearer",
  },
  {
    method: "DELETE",
    path: "/api/v1/webhooks/{id}",
    operationId: "deleteWebhook",
    auth: "bearer",
  },
  {
    method: "POST",
    path: "/api/v1/webhooks/{id}/verify",
    operationId: "verifyWebhook",
    auth: "bearer",
  },
  {
    method: "POST",
    path: "/api/v1/webhooks/{id}/verification-attempts",
    operationId: "createWebhookVerificationAttempt",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/webhooks/{id}/verification-attempts/{attempt_id}",
    operationId: "getWebhookVerificationAttempt",
    auth: "bearer",
  },
  {
    method: "POST",
    path: "/api/v1/webhooks/{id}/rotate-secret",
    operationId: "rotateWebhookSecret",
    auth: "bearer",
  },
  {
    method: "POST",
    path: "/api/v1/webhooks/{id}/rotate-secret/prepare",
    operationId: "prepareWebhookSecret",
    auth: "bearer",
  },
  {
    method: "POST",
    path: "/api/v1/webhooks/{id}/rotate-secret/activate",
    operationId: "activateWebhookSecret",
    auth: "bearer",
  },
  {
    method: "POST",
    path: "/api/v1/webhooks/{id}/rotate-secret/retire",
    operationId: "retireWebhookSecret",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/webhooks/events",
    operationId: "listWebhookEvents",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/webhooks/{id}/deliveries",
    operationId: "listWebhookDeliveries",
    auth: "bearer",
  },
  {
    method: "POST",
    path: "/api/v1/webhooks/{id}/deliveries/{delivery_id}/redeliver",
    operationId: "redeliverWebhookDelivery",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/health",
    operationId: "getHealth",
    auth: "none",
  },
  {
    method: "POST",
    path: "/api/v1/mcp",
    operationId: "createMcpJsonRpcResponse",
    auth: "bearer",
    kind: "jsonrpc",
  },
  {
    method: "GET",
    path: "/api/v1/reports",
    operationId: "getReports",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/reports/daily",
    operationId: "getDailyReportSnapshot",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/reports/weekly",
    operationId: "getWeeklyReportSnapshot",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/reports/monthly",
    operationId: "getMonthlyReportSnapshot",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/reports/resolutions",
    operationId: "getResolutionReport",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/trader/{address}/export",
    operationId: "getTraderExportSnapshot",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/usage",
    operationId: "getUsage",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/pick-of-the-day",
    operationId: "getPickOfTheDay",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/pick-of-the-day/archive",
    operationId: "getPickOfTheDayArchive",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/pick-of-the-day/stats",
    operationId: "getPickOfTheDayStats",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/pick-of-the-day/picks/{pick_id}/wallets/{address}/markets",
    operationId: "getPickOfTheDayWalletMarkets",
    auth: "bearer",
  },
  {
    method: "GET",
    path: "/api/v1/pick-of-the-day/ledger",
    operationId: "getPickOfTheDayLedger",
    // Keyless since #16459: the commitment ledger is published to be
    // republished, so a client can read it with no key configured.
    auth: "none",
  },
  {
    method: "GET",
    path: "/api/v1/pick-of-the-day/ledger/{pick_id}",
    operationId: "getPickOfTheDayLedgerEntry",
    auth: "none",
  },
  {
    method: "POST",
    path: "/api/v1/agents/register",
    operationId: "registerAgent",
    // `security: []` in the document: minting a sandbox key is the one write
    // that must work before a caller has any credential.
    auth: "none",
  },
  {
    method: "POST",
    path: "/api/v1/checkout",
    operationId: "createAgentCheckout",
    auth: "none",
  },
  {
    method: "GET",
    path: "/api/v1/checkout/{session_id}",
    operationId: "getAgentCheckoutStatus",
    auth: "none",
  },
  {
    method: "POST",
    path: "/api/v1/checkout/{session_id}/claim",
    operationId: "claimAgentCheckout",
    auth: "none",
  },
  {
    method: "GET",
    path: "/api/v1/mpp/large-trades",
    operationId: "mppListLargeTrades",
    auth: "none",
  },
  {
    method: "GET",
    path: "/api/v1/mpp/games",
    operationId: "mppListGames",
    auth: "none",
  },
  {
    method: "GET",
    path: "/api/v1/mpp/trader/{address}",
    operationId: "mppGetTrader",
    auth: "none",
  },
] as const satisfies readonly ApiClientOperation[];

export type ApiOperationId =
  (typeof API_CLIENT_OPERATIONS)[number]["operationId"];

/** Operations whose success body is a `text/*` document; read with `text()`. */
export type TextOperationId = Extract<
  (typeof API_CLIENT_OPERATIONS)[number],
  { kind: "text" }
>["operationId"];

/** Operations whose success body is JSON-RPC 2.0; read with `mcp()`. */
export type JsonRpcOperationId = Extract<
  (typeof API_CLIENT_OPERATIONS)[number],
  { kind: "jsonrpc" }
>["operationId"];

/** Operations whose success body is an open SSE stream; read through `stream.ts`. */
export type SseOperationId = Extract<
  (typeof API_CLIENT_OPERATIONS)[number],
  { kind: "sse" }
>["operationId"];

/**
 * Published operations whose success is a redirect, with the method that
 * follows it (#16137). These have no 2xx body, so they are absent from
 * `API_CLIENT_OPERATIONS` and from the generated `schema.ts`;
 * `scripts/check-sdk-openapi-drift.mjs` requires every redirect-only spec
 * operation to be declared here, so one cannot go missing in silence again.
 */
export const REDIRECT_OPERATIONS = [

  {
    method: "GET",
    path: "/api/v1/trader/{address}/export/download",
    operationId: "downloadTraderExport",
    auth: "bearer",
    status: 302,
    handledBy:
      "getTraderExportDownloadUrl() resolves the Location; downloadTraderExport() then fetches the object with no Authorization header.",
  },
  { method: "GET", path: "/api/v1/datasets/whale-trades/{job_id}/download", operationId: "downloadWhaleDataset", auth: "bearer", status: 302, handledBy: "getWhaleDatasetDownloadUrl() resolves Location; fetch it without Authorization and verify the manifest hashes." },
  {
    method: "GET",
    path: "/api/v1/openapi.json",
    operationId: "redirectApiOpenapiSpec",
    auth: "none",
    status: 307,
    handledBy:
      "No method: the document is public and static, so fetch the URL directly and let your runtime follow the redirect. This package ships the same contract as generated types in schema.ts.",
  },
] as const satisfies readonly ApiRedirectOperation[];

/**
 * Published operations this client deliberately does not wrap, with the
 * reason. The drift check requires every remaining spec operation to be
 * accounted for here, so "unsupported" is always a stated decision. An
 * operation that still answers 200 may appear here only while the spec marks
 * it `deprecated`: 0.32.0 dropped the September rename aliases (#29350), whose
 * paths stay live until their 2027-02-01 sunset (#29351).
 */
export const UNSUPPORTED_OPERATIONS = [
  {
    method: "GET",
    path: "/api/v1/whale-trades",
    operationId: "listWhaleTrades",
    reason: "Deprecated alias (#16304), sunset 2027-02-01: use listLargeTrades().",
  },
  {
    method: "GET",
    path: "/api/v1/whale-trades/history",
    operationId: "listWhaleTradeHistory",
    reason: "Deprecated alias (#16304), sunset 2027-02-01: use listLargeTradeHistory().",
  },
  {
    method: "GET",
    path: "/api/v1/whale-trades/{id}",
    operationId: "getWhaleTrade",
    reason: "Deprecated alias (#16304), sunset 2027-02-01: use getLargeTrade().",
  },
  {
    method: "GET",
    path: "/api/v1/whale-trades/{id}/counterparties/executions",
    operationId: "listWhaleTradeCounterpartyExecutions",
    reason: 'Deprecated alias (#16304), sunset 2027-02-01: use call("listLargeTradeCounterpartyExecutions").',
  },
  {
    method: "GET",
    path: "/api/v1/whale-trades/{id}/counterparties/executions/{execution_id}/makers",
    operationId: "listWhaleTradeCounterpartyMakers",
    reason: 'Deprecated alias (#16304), sunset 2027-02-01: use call("listLargeTradeCounterpartyMakers").',
  },
  {
    method: "GET",
    path: "/api/v1/markets/smart-money-flows",
    operationId: "listSmartMoneyFlows",
    reason: "Deprecated alias (#16308), sunset 2027-02-01: use listSharpMoneyFlows().",
  },
  {
    method: "GET",
    path: "/api/v1/platforms",
    operationId: "getPlatforms",
    reason: "Deprecated alias (#16315), sunset 2027-02-01: use getCoverage().",
  },
  {
    method: "GET",
    path: "/api/v1/market/{condition_id}/intel",
    operationId: "getMarketIntel",
    reason: "Deprecated alias (#16312), sunset 2027-02-01: use getMarketFlow().",
  },
  {
    method: "POST",
    path: "/api/v1/markets/intel/batch",
    operationId: "batchGetMarketIntel",
    reason: "Deprecated alias (#16312), sunset 2027-02-01: use batchGetMarketFlow().",
  },
  {
    method: "GET",
    path: "/api/v1/insider-radar",
    operationId: "listInsiderRadar",
    reason: "Deprecated alias (#16301), sunset 2027-02-01: use listSuspiciousTrades().",
  },
  {
    method: "GET",
    path: "/api/v1/insider-radar/{id}",
    operationId: "getInsiderRadarFlag",
    reason: "Deprecated alias (#16301), sunset 2027-02-01: use getSuspiciousTrade().",
  },
  {
    method: "GET",
    path: "/api/v1/sports/pre-game-sides",
    operationId: "listPreGameSides",
    reason: "Retired permanently: this path returns 410 endpoint_retired. Use edgeHunter.get() with a Max credential.",
  },
  {
    method: "GET",
    path: "/api/v1/sports/pre-game-side-observations",
    operationId: "listPreGameSideObservations",
    reason: "Retired permanently: this path returns 410 endpoint_retired. Use edgeHunter.get() with a Max credential.",
  },
  {
    method: "GET",
    path: "/api/v1/sports-edge-signals",
    operationId: "listSportsEdgeSignals",
    reason: "Retired permanently: this path returns 410 endpoint_retired. Use edgeHunter.get() with a Max credential.",
  },
  {
    method: "GET",
    path: "/api/v1/sports-edge-observations",
    operationId: "listSportsEdgeObservations",
    reason: "Retired permanently: this path returns 410 endpoint_retired. Use edgeHunter.get() with a Max credential.",
  },

  {
    method: "GET",
    path: "/api/v1/mcp",
    operationId: "openMcpEventStream",
    reason:
      "The MCP endpoint offers no server-to-client stream: GET answers 405 by design, so a client that reconnects to it would loop (#16354). Post JSON-RPC with mcp() instead.",
  },
] as const satisfies readonly ApiUnsupportedOperation[];

/**
 * The writes the API replays under `Idempotency-Key`: a second request with
 * the same key and the same body returns the first result instead of
 * repeating the write. Source of truth: the operations declaring the
 * `Idempotency-Key` header parameter in `web/public/api/v1/openapi.json`,
 * pinned by `scripts/check-sdk-openapi-drift.mjs` (#16182). Only these are
 * retried on a transport or 5xx failure, and only when a key is set; a key on
 * any other operation is refused before the request, since the server would
 * ignore it and a retry could repeat the side effect (`verifyWebhook` sends
 * a challenge to your URL each time; `submitTraderExport` starts a job).
 */
export const IDEMPOTENT_WRITE_OPERATIONS = [
  "createAgentCheckout",
  "createWebhookVerificationAttempt",
  "createWebhook",
  "updateWebhook",
  "deleteWebhook",
  "rotateWebhookSecret",
  "prepareWebhookSecret",
  "activateWebhookSecret",
  "retireWebhookSecret",
  "redeliverWebhookDelivery",
] as const satisfies readonly ApiOperationId[];
export type IdempotentWriteOperationId =
  (typeof IDEMPOTENT_WRITE_OPERATIONS)[number];

/**
 * POST operations that read and never write (#16182): the batch lookups.
 * `POST /api/v1/traders/batch`, `POST /api/v1/markets/flow/batch` and
 * `POST /api/v1/markets/close/batch` resolve
 * their inputs and store nothing (`backend/src/api_v1/handlers/batch.rs`), so
 * a repeat cannot duplicate a side effect. Each attempt is one request
 * against the account's quota and one reservation of batch item units, which
 * is exactly what a retried GET costs, so they are retried like a GET. Every
 * other POST, PATCH or DELETE is retried only as a keyed write above.
 */
export const READ_ONLY_POST_OPERATIONS = [
  "batchGetTraders",
  "batchGetMarketFlow",
  "batchGetMarketClose",
] as const satisfies readonly ApiOperationId[];

/**
 * Writes whose repeat converges on the state the first one reached, so a
 * retry cannot repeat a side effect and needs no `Idempotency-Key` (#16254).
 * `POST /api/v1/trader/{address}/export/cancel` moves a job at most once and
 * answers its current state every time: a second cancel of a cancelled job
 * returns it unchanged, and a cancel that lost the race to a finished file
 * returns the ready job. They are retried like a read; the API does not read
 * an `Idempotency-Key` on them, so one is refused like on any other write.
 */
export const CONVERGENT_WRITE_OPERATIONS = [
  "cancelWhaleDataset",
  "cancelTraderExport",
] as const satisfies readonly ApiOperationId[];

const idempotentWrites: ReadonlySet<string> = new Set(IDEMPOTENT_WRITE_OPERATIONS);
const readOnlyPosts: ReadonlySet<string> = new Set(READ_ONLY_POST_OPERATIONS);
const convergentWrites: ReadonlySet<string> = new Set(CONVERGENT_WRITE_OPERATIONS);

/**
 * How `call()` may repeat an operation that failed with 429, 502, 503, 504 or
 * a network error before any response (#16182):
 * - `"read"`: a GET, a POST that changes nothing
 *   (`READ_ONLY_POST_OPERATIONS`) or a convergent write, repeated without
 *   conditions.
 * - `"keyed"`: an `IDEMPOTENT_WRITE_OPERATIONS` member, repeated only when
 *   the request carries an `Idempotency-Key`, with the same key and the same
 *   bytes on every attempt.
 * - `"never"`: any other write; the first failure is thrown.
 */
export type RetryEligibility = "read" | "keyed" | "never";

/** The retry class of an operation; see `RetryEligibility`. */
export function retryEligibility(
  operation: Pick<ApiClientOperation, "method" | "operationId">,
): RetryEligibility {
  if (
    operation.method === "GET" ||
    readOnlyPosts.has(operation.operationId) ||
    convergentWrites.has(operation.operationId)
  ) {
    return "read";
  }
  return idempotentWrites.has(operation.operationId) ? "keyed" : "never";
}

/**
 * Trader skill grade. Source of truth:
 * `components.schemas.Trader.properties.grade.enum` (S highest, F lowest).
 */
export const GRADES = ["S", "A", "B", "C", "D", "F"] as const;
export type Grade = (typeof GRADES)[number];

export type ApiQueryValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly (string | number | boolean)[];

export interface ApiRequestOptions {
  path?: Record<string, string | number>;
  query?: Record<string, ApiQueryValue>;
  body?: unknown;
  headers?: Record<string, string>;
  /** Reject query names the operation does not publish before it runs. */
  strictQuery?: boolean;
  /** Cooperative cancellation; composed with the request deadline. */
  signal?: AbortSignal;
  /**
   * Per-call deadline in ms, overriding the client default; `null` disables
   * it for this call. The SSE stream (`streamFeed`) never has one. Retries
   * share this one deadline: no retry is started that cannot finish inside it.
   */
  timeoutMs?: number | null;
  /**
   * Retries for this call, overriding the client's `maxRetries` (#14281).
   * `0` sends exactly one request, which is the SDK's behaviour before retries.
   */
  maxRetries?: number;
  /**
   * Sent as the `Idempotency-Key` header. Accepted only on the
   * `IDEMPOTENT_WRITE_OPERATIONS` (`createWebhook`, `updateWebhook`,
   * `deleteWebhook`, `rotateWebhookSecret`, `prepareWebhookSecret`,
   * `activateWebhookSecret`, `retireWebhookSecret`, `redeliverWebhookDelivery`,
   * `createWebhookVerificationAttempt`),
   * where a replay with the same key and body returns the first result
   * instead of repeating the write; on any other operation `call()` throws
   * before sending, since the server would ignore the key (#16182). A keyed
   * write is the only non-read request the SDK retries, always with the
   * same key and the same body bytes. On `IdempotencyInProgressError`, or
   * when the outcome is unknown after a timeout or exhausted retries, send
   * the SAME key and body again to learn what happened; never mint a new key
   * for the same intent.
   * The effective header, after this option overrides `headers`, must be
   * nonempty after trimming and at most 255 UTF-8 bytes. Invalid keys throw
   * before fetch, even with `maxRetries: 0`; omit the key for one attempt.
   */
  idempotencyKey?: string;
}

export interface ApiClientOptions {
  /**
   * The server URL, one of the `servers` in the OpenAPI document:
   * `https://api.0xinsider.com` (the default) or
   * `https://0xinsider.com/sandbox`. A path on it is kept, so every operation
   * path (`/api/v1/...`) is appended after it (#16138: the path used to be
   * discarded, which sent a sandbox client to the live host). Trailing slashes
   * are trimmed, and a trailing `/api/v1` is removed once, since the operation
   * paths carry it.
   */
  baseUrl?: string;
  /**
   * The `oxi_sk_live_*` secret API key, or a sandbox key (`oxi_sk_test_*`)
   * when `sandbox` is set.
   */
  apiKey?: string;
  /**
   * Explicit sandbox mode (#16138). `baseUrl` defaults to
   * `SANDBOX_BASE_URL` (`https://0xinsider.com/sandbox`), every operation is
   * allowed without a key, since the sandbox needs no credential, and a live
   * key (`oxi_sk_live_*`) is refused by the constructor so it is never sent
   * there. A sandbox key from `POST /api/v1/agents/register` is optional and
   * is sent when given. `OxinsiderApiClient.sandbox()` builds one.
   */
  sandbox?: boolean;
  /** Override the global `fetch` (e.g. for testing or a proxy agent). */
  fetch?: typeof fetch;
  /**
   * Deadline for every request, connect to body, in ms. Default
   * `DEFAULT_TIMEOUT_MS` (15 000); `null` disables it. A request that misses
   * it rejects with `RequestTimeoutError`. Long-lived reads (`streamFeed`)
   * are not subject to it (#11115).
   */
  timeoutMs?: number | null;
  /**
   * How many times a failed idempotent request is retried (#14281). Default
   * `DEFAULT_MAX_RETRIES` (2); `0` disables retries.
   *
   * Retried: a GET, a POST that changes nothing (`READ_ONLY_POST_OPERATIONS`), or an
   * `IDEMPOTENT_WRITE_OPERATIONS` write carrying an `Idempotency-Key`, that
   * failed with 408, 429, 502, 503, 504, or a network error before any
   * response (`retryEligibility`, #16182). A 408 is the server's own timeout
   * (`request_timeout`, #16146): it carries `Retry-After` on a GET, and a
   * keyed write replays safely. The wait is the
   * response's `Retry-After` (delta-seconds or an HTTP-date, `parseRetryAfter`)
   * plus up to 250 ms of jitter when present, otherwise a jittered exponential
   * backoff from 500 ms capped at 8 s. A `Retry-After` longer than
   * `RETRY_AFTER_CEILING_MS` (60 s) is not waited out; the error is thrown so
   * the caller can schedule it from `retryAfterSeconds` or `retryAt`. Never retried: 400, 401, 402, 403, 404, 409, 500, a write
   * without a key, this client's own timeout, or a caller abort. A retry never starts unless it
   * can finish inside `timeoutMs`, and a caller `AbortSignal` ends a backoff at
   * once.
   */
  maxRetries?: number;
}

/** Default production API base used when `baseUrl` is omitted. */
export const DEFAULT_BASE_URL = "https://api.0xinsider.com";

/**
 * The sandbox server, the second `servers` entry of the OpenAPI document: no
 * credential, no production data, every documented operation answered with
 * its example or a deterministic sample, `?sandbox_status=<code>` for a
 * documented error, and `X-Oxi-Sandbox: true` on every response. The two
 * Markdown documents answer `200 text/markdown` there and the export download
 * answers its `302` to a sample file the sandbox serves itself. `GET
 * /api/v1/stream` is the one operation it does not simulate and answers 400,
 * because an SSE stream is a live connection rather than a body.
 */
export const SANDBOX_BASE_URL = "https://0xinsider.com/sandbox";

/** A live secret key starts with this; the sandbox never needs one. */
const LIVE_KEY_PREFIX = "oxi_sk_live_";

/** Default per-request deadline; see `ApiClientOptions.timeoutMs`. */
export const DEFAULT_TIMEOUT_MS = 15_000;

/** Default retry budget; see `ApiClientOptions.maxRetries`. */
export const DEFAULT_MAX_RETRIES = 2;

/** Statuses a retry can fix: rate limited, or a gateway/availability failure. */
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([408, 429, 502, 503, 504]);
const RETRY_BASE_DELAY_MS = 500;
const RETRY_MAX_BACKOFF_MS = 8_000;
const RETRY_JITTER_MS = 250;

function assertRetryCount(value: number, source: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${source} must be a non-negative integer, got ${String(value)}`);
  }
  return value;
}

function assertTimeoutMs(value: number | null, source = "timeoutMs"): number | null {
  if (value === null) return null;
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMER_DELAY_MS) {
    throw new RangeError(
      `${source} must be an integer from 1 to ${String(MAX_TIMER_DELAY_MS)} ms or null, got ${String(value)}`,
    );
  }
  return value;
}

function normalizeApiKey(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new TypeError("apiKey must be a string when provided.");
  }
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (/[\s\p{Cc}]/u.test(trimmed)) {
    throw new Error(
      "apiKey must not contain whitespace or ASCII control characters.",
    );
  }
  return trimmed;
}

/**
 * Milliseconds to wait before retry `attempt` (0-based), or `null` when the
 * server asked for a wait a retry loop should not hold. The ceiling check
 * runs on the server's number before jitter is added, so the value handed to
 * the timer is at most `RETRY_AFTER_CEILING_MS + RETRY_JITTER_MS`, far inside
 * the timer range (`MAX_TIMER_DELAY_MS`, `retry.ts`).
 */
function retryDelayMs(attempt: number, retryAfter: number | null): number | null {
  if (retryAfter !== null) {
    const requested = retryAfter * 1000;
    if (requested > RETRY_AFTER_CEILING_MS) return null;
    return requested + Math.random() * RETRY_JITTER_MS;
  }
  const ceiling = Math.min(RETRY_MAX_BACKOFF_MS, RETRY_BASE_DELAY_MS * 2 ** attempt);
  return ceiling / 2 + Math.random() * (ceiling / 2);
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    host === "localhost" ||
    host === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/**
 * The API key travels as a bearer header on every request, so the base URL
 * decides who receives it. Only `https:` is accepted, with `http:` allowed for
 * a loopback host (a local backend on `localhost` or `127.0.0.1`). Anything
 * else throws from the constructor, before any request is sent (#11115).
 */
export function assertTrustedBaseUrl(baseUrl: string): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`0xinsider API baseUrl is not a valid URL: ${baseUrl}`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    throw new Error(
      `Refusing to send the API key to ${url.origin}: baseUrl must use https: (http: is accepted only for a loopback host such as localhost or 127.0.0.1).`,
    );
  }
  if (url.search || url.hash || url.href.includes("?") || url.href.includes("#")) {
    throw new TypeError(
      `0xinsider API baseUrl must not include a query string or fragment: ${baseUrl}`,
    );
  }
  return url;
}

/**
 * The server URL as this client stores it: origin plus path, trailing slashes
 * trimmed, and a trailing `/api/v1` removed once. Every operation path starts
 * with `/api/v1/`, so a base that already ends in it would double the prefix;
 * before #16138 such a base worked only because the path was discarded, and
 * this keeps it working.
 */
function normalizeBaseUrl(base: URL): string {
  const trimmed = base.toString().replace(/\/+$/, "");
  return trimmed.replace(/\/api\/v1$/, "");
}

/**
 * Join an `/api/v1/...` path onto the server URL, keeping the server's own
 * path (`/sandbox`) exactly once. REST (`buildUrl`) and the SSE stream
 * (`stream.ts`) both resolve through this, so the two cannot disagree about
 * where a path-bearing base points (#16138: `new URL("/api/v1/...", base)`
 * resolved against the origin and dropped `/sandbox`).
 */
export function resolveApiUrl(baseUrl: string, path: string): URL {
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return new URL(`${baseUrl}${suffix}`);
}

/**
 * One signal that aborts on the deadline OR when the caller's signal aborts,
 * composed with `AbortSignal.any`, which every supported Node release has.
 */
export function composeSignals(
  timeoutMs: number | null,
  caller?: AbortSignal,
): AbortSignal | undefined {
  return composeRequestSignal(timeoutMs, caller).signal;
}

interface RequestSignal {
  signal: AbortSignal | undefined;
  timeout?: AbortSignal;
}

/**
 * Keep cancellation live through body consumption. `timeout` is returned so a
 * catch can tell the deadline from a caller abort by reason identity (#19749).
 */
function composeRequestSignal(
  timeoutMs: number | null,
  caller?: AbortSignal,
  source = "timeoutMs",
): RequestSignal {
  const validatedTimeout = assertTimeoutMs(timeoutMs, source);
  const timeout =
    validatedTimeout === null ? undefined : AbortSignal.timeout(validatedTimeout);
  if (!timeout) return { signal: caller };
  if (!caller) return { signal: timeout, timeout };
  return { signal: AbortSignal.any([caller, timeout]), timeout };
}

interface ExportVerification {
  jobId: number;
  expectedSha256: string;
  expectedSizeBytes: number;
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

function parseContentLength(header: string | null): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function hasNonIdentityContentEncoding(headers: Headers): boolean {
  const raw = headers.get("content-encoding");
  if (!raw) return false;
  return raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0)
    .some((token) => token !== "identity");
}

function exportVerificationFromManifest(
  jobId: number,
  manifest: Pick<
    TraderExportArtifactManifest | WhaleDatasetArtifactManifest,
    "content_sha256" | "content_size_bytes"
  >,
  status: unknown,
): ExportVerification {
  if (
    typeof manifest.content_sha256 !== "string" ||
    !SHA256_HEX_PATTERN.test(manifest.content_sha256) ||
    typeof manifest.content_size_bytes !== "number" ||
    !Number.isSafeInteger(manifest.content_size_bytes) ||
    manifest.content_size_bytes < 0
  ) {
    throw new InvalidResponseError(
      200,
      `Export job ${String(jobId)} returned an invalid artifact manifest checksum or byte size.`,
      status,
    );
  }
  return {
    jobId,
    expectedSha256: manifest.content_sha256.toLowerCase(),
    expectedSizeBytes: manifest.content_size_bytes,
  };
}

const EXPORT_BODY_CLEANUP_TIMEOUT_MS = 2_000;

/** A failed transfer keeps its primary error and an observable cleanup cause. */
function exportCleanupCause(primary: unknown, cleanup: Error): unknown {
  if ((typeof primary === "object" && primary !== null) || typeof primary === "function") {
    try {
      const previousCause = (primary as { cause?: unknown }).cause;
      Object.defineProperty(primary, "cause", {
        configurable: true,
        writable: true,
        value: previousCause === undefined ? cleanup : new AggregateError(
          [previousCause, cleanup], "The original cause and export body cleanup failure",
        ),
      });
      return primary;
    } catch (annotationError: unknown) {
      return new AggregateError(
        [primary, cleanup, annotationError],
        "Export failed and its body cleanup diagnostic could not be attached",
        { cause: primary },
      );
    }
  }
  return new AggregateError(
    [primary, cleanup], "Export failed and its body cleanup also failed", { cause: primary },
  );
}

/** Observe cancellation without buffering an unbounded object-store error body. */
async function releaseExportBody(
  cancel: ((reason: unknown) => Promise<void>) | undefined,
  primary: unknown,
): Promise<unknown> {
  if (!cancel) return primary;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelled = Promise.resolve().then(() => cancel(primary)).then(
    () => undefined,
    (cause: unknown) => new Error("Export body cancellation failed", { cause }),
  );
  const deadline = new Promise<Error>((resolve) => {
    timer = setTimeout(() => resolve(new Error(
      `Export body cleanup did not settle within ${String(EXPORT_BODY_CLEANUP_TIMEOUT_MS)} ms; completion is unknown`,
    )), EXPORT_BODY_CLEANUP_TIMEOUT_MS);
  });
  try {
    const failure = await Promise.race([cancelled, deadline]);
    return failure ? exportCleanupCause(primary, failure) : primary;
  } finally {
    clearTimeout(timer);
  }
}

/** Own only the latest body/reader until the response is handed to the caller. */
class ExportBodyOwner {
  private cancel: ((reason: unknown) => Promise<void>) | undefined;

  response(response: Response): void {
    this.cancel = (reason) => response.body?.cancel(reason) ?? Promise.resolve();
  }

  reader(reader: ReadableStreamDefaultReader<Uint8Array>) {
    let finished = false;
    let cancellation: Promise<void> | undefined;
    const finish = () => {
      if (finished) return;
      finished = true;
      reader.releaseLock();
    };
    const cancel = (reason: unknown): Promise<void> => {
      if (cancellation) return cancellation;
      if (finished) return Promise.resolve();
      finished = true;
      cancellation = Promise.resolve().then(() => reader.cancel(reason)).finally(() => reader.releaseLock());
      return cancellation;
    };
    // Record the reader before hash or Response construction can throw.
    this.cancel = cancel;
    return { reader, finish, cancel, active: () => !finished };
  }

  transfer(): void {
    this.cancel = undefined;
  }

  release(primary: unknown): Promise<unknown> {
    const cancel = this.cancel;
    this.cancel = undefined;
    return releaseExportBody(cancel, primary);
  }
}

/**
 * Hash decoded bytes with backpressure, enforce `expectedSizeBytes` before
 * forwarding overflowing chunks, and finish the reader owner. Without a
 * verification the response passes through untouched: the request signal is
 * an `AbortSignal.any` composition, so no listener waits on the body's end.
 */
function managedExportBody(
  response: Response,
  owner: ExportBodyOwner,
  verification?: ExportVerification,
): Response {
  if (!verification) return response;
  const declaredLength = parseContentLength(response.headers.get("content-length"));
  if (
    declaredLength !== null &&
    !hasNonIdentityContentEncoding(response.headers) &&
    declaredLength !== verification.expectedSizeBytes
  ) {
    throw new ExportIntegrityError(
      verification.jobId,
      verification.expectedSha256,
      null,
      verification.expectedSizeBytes,
      0,
      new Error(
        `Response Content-Length (${String(declaredLength)}) does not match manifest content_size_bytes (${String(verification.expectedSizeBytes)})`,
      ),
    );
  }
  if (!response.body) {
    throw new ExportIntegrityError(
      verification.jobId, verification.expectedSha256, null, verification.expectedSizeBytes, 0,
    );
  }
  const lease = owner.reader(response.body.getReader());
  const hasher = createHash("sha256");
  let actualSizeBytes = 0;
  let consumerCancelled = false;
  const integrityFailure = (cause: unknown): unknown => new ExportIntegrityError(
    verification.jobId, verification.expectedSha256, null,
    verification.expectedSizeBytes, actualSizeBytes, cause,
  );
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await lease.reader.read();
      } catch (error: unknown) {
        if (consumerCancelled) return;
        // A rejected read is terminal; release the lock rather than cancel
        // an already errored stream and relabel its original failure.
        lease.finish();
        controller.error(integrityFailure(error));
        return;
      }
      if (consumerCancelled || !lease.active()) return;
      try {
        if (chunk.done) {
          lease.finish();
          const actualSha256 = hasher.digest("hex");
          if (
            actualSizeBytes !== verification.expectedSizeBytes ||
            actualSha256 !== verification.expectedSha256
          ) {
            controller.error(new ExportIntegrityError(
              verification.jobId, verification.expectedSha256, actualSha256,
              verification.expectedSizeBytes, actualSizeBytes,
            ));
          } else {
            controller.close();
          }
          return;
        }
        const nextSizeBytes = actualSizeBytes + chunk.value.byteLength;
        if (nextSizeBytes > verification.expectedSizeBytes) {
          actualSizeBytes = nextSizeBytes;
          const overflowError = new ExportIntegrityError(
            verification.jobId,
            verification.expectedSha256,
            null,
            verification.expectedSizeBytes,
            actualSizeBytes,
          );
          const primary = await releaseExportBody(lease.cancel, overflowError);
          if (!consumerCancelled) controller.error(primary);
          return;
        }
        hasher.update(chunk.value);
        actualSizeBytes = nextSizeBytes;
        controller.enqueue(chunk.value);
      } catch (error: unknown) {
        const primary = await releaseExportBody(lease.cancel, error);
        if (!consumerCancelled) {
          controller.error(
            primary instanceof ExportIntegrityError ? primary : integrityFailure(primary),
          );
        }
      }
    },
    cancel(reason: unknown) {
      consumerCancelled = true;
      return lease.cancel(reason);
    },
  });
  const result = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  owner.response(result);
  return result;
}

/** JSON-RPC methods `POST /api/v1/mcp` answers without a credential. */
function isKeylessMcpMethod(method: string): boolean {
  return (
    method === "initialize" ||
    method === "ping" ||
    method === "tools/list" ||
    method === "server/discover" ||
    method.startsWith("notifications/")
  );
}

/**
 * Whether an abort reason is a deadline: the `TimeoutError` that
 * `AbortSignal.timeout` aborts with. The REST loop reads it to stop retrying,
 * and the stdio MCP server reads it to report `request_timeout` rather than a
 * transport failure.
 */
export function isTimeoutAbort(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "TimeoutError"
  );
}

/** Standard single-resource envelope: `{ object, data, meta }`. */
export interface ApiEnvelope<T> {
  object: string;
  data: T;
  meta?: ClientResponseMeta;
}

/** Stripe-style list envelope: `{ object: "list", data, has_more, next_cursor?, next_offset?, total?, meta }`. */
export interface ApiListEnvelope<T> {
  object: "list";
  data: T[];
  has_more: boolean;
  next_cursor?: string | null;
  next_offset?: number | null;
  total?: number | null;
  meta?: ClientResponseMeta;
  /**
   * When this body was computed, on endpoints that publish a freshness envelope
   * (`markets/explore` today). Absent elsewhere.
   *
   * Pair it with `fresh_for_seconds` to bound how long you reuse the body:
   * `fresh_for_seconds - age(computed_at)`. The remainder is deliberately not
   * pre-subtracted, because a cached body cannot carry a number that changes
   * while it sits in a cache. Both are excluded from the `ETag` validator, so a
   * body recomputed with identical data keeps its validator.
   */
  computed_at?: string;
  /** How long the body computed at `computed_at` is good for, in seconds. */
  fresh_for_seconds?: number;
}

export type CategorySkillStatus =
  "live" | "insufficient" | "stale" | "unknown" | "degraded";

export interface CategorySkillStatusCounts {
  live: number;
  insufficient: number;
  stale: number;
  unknown: number;
  degraded: number;
}

/** Query parameters accepted by {@link OxinsiderApiClient.listGames}. */
export type GamesListParams = OperationQuery["listGames"];

/** Query parameters accepted by {@link OxinsiderApiClient.listFutures}. */
export type FuturesListParams = OperationQuery["listFutures"];

/** Query parameters accepted by {@link OxinsiderApiClient.listGameMarkets}. */
export type GameMarketsListParams = OperationQuery["listGameMarkets"];

/** Query parameters accepted by {@link OxinsiderApiClient.listProps}. */
export type PropsListParams = OperationQuery["listProps"];

/** Query parameters accepted by {@link OxinsiderApiClient.getFairPrice}. */
export type FairPriceParams = OperationQuery["getFairPrice"];

/** Query parameters accepted by {@link OxinsiderApiClient.getFeeQuote}. */
export type FeeQuoteParams = OperationQuery["getFeeQuote"];

/** Query parameters accepted by {@link OxinsiderApiClient.listSettledMarkets}. */
export type SettledMarketsListParams = OperationQuery["listSettledMarkets"];

/** Query parameters accepted by {@link OxinsiderApiClient.listGameTrades}. */
export type GameTradesParams = OperationQuery["listGameTrades"];

/** One fill in a game, as the game page's activity list shows it. */
export type { GameTrade } from "./schema.js";

/** Query parameters accepted by {@link OxinsiderApiClient.listMarketTrades}. */
export type MarketTradesParams = OperationQuery["listMarketTrades"];

/** Query parameters accepted by {@link OxinsiderApiClient.listTradersGradeAt}. */
export type TradersGradeAtParams = OperationQuery["listTradersGradeAt"];

/** Query parameters accepted by {@link OxinsiderApiClient.listPriceMoves}. */
export type PriceMovesParams = OperationQuery["listPriceMoves"];

/** Query parameters accepted by {@link OxinsiderApiClient.listMarketPriceMoves}. */
export type MarketPriceMovesParams = OperationQuery["listMarketPriceMoves"];

/** One game: both sides, its schedule, its provider status and its markets. */
export type { Game } from "./schema.js";

/** Optional selection axes shared by every Max-only Edge Hunter view. */
export type EdgeHunterSelectionParams = Pick<OperationQuery["getEdgeHunter"],
  "kind" | "sports" | "leagues" | "market_types" | "condition_ids" | "event_slugs" | "series_slugs" | "category">;
/** Quoted board selection, grade floor and cap; existing defaults remain compatible. */
export type EdgeHunterBoardParams = EdgeHunterSelectionParams &
  Pick<OperationQuery["getEdgeHunter"], "horizon_hours" | "min_grade" | "limit"> & { view?: "board" };
/** Full ranked records with category, grade and horizon projection before pagination. */
export type EdgeHunterSignalsParams = EdgeHunterSelectionParams & Pick<OperationQuery["getEdgeHunter"], "limit" | "cursor" | "horizon_hours" | "min_grade"> & { view: "signals" };
/**
 * Full observation evidence; cohort is required, including for empty pages.
 * admission "most_held_48h" (cohort "wider_holder" only) opts in to the
 * most-held selection, "most_held_48h_by_type" (which requires
 * market_types) to the same rule within each named market type, and
 * "most_held_48h_min_25_usd" to the same rule counting only graded holders
 * with $25 or more in the market (each row carries that count as
 * indexed_graded_holders_min_25_usd); the read then requires the server to
 * echo it. place_exits_since (with an admission) adds place_exits: the
 * selection's place stays that ended before kickoff since that time, with
 * why, readable after the game starts.
 */
export type EdgeHunterObservationsParams = EdgeHunterSelectionParams & Pick<OperationQuery["getEdgeHunter"], "limit" | "cursor" | "admission" | "place_exits_since"> & { view: "observations"; cohort: NonNullable<OperationQuery["getEdgeHunter"]["cohort"]> };
export type EdgeHunterAdvancedParams = EdgeHunterSignalsParams | EdgeHunterObservationsParams;
export type EdgeHunterParams = EdgeHunterBoardParams | EdgeHunterAdvancedParams;
const EDGE_HUNTER_SELECTION_ARRAYS = ["sports", "leagues", "market_types", "condition_ids", "event_slugs", "series_slugs"] as const;
const EDGE_HUNTER_SELECTION_AXES = ["kind", "category", ...EDGE_HUNTER_SELECTION_ARRAYS] as const;

function requestedEdgeHunterAxes(query: ApiRequestOptions["query"] = {}): (typeof EDGE_HUNTER_SELECTION_AXES)[number][] {
  return EDGE_HUNTER_SELECTION_AXES.filter(key => {
    const value = query[key];
    if (value === undefined || value === null) return false;
    return key !== "category" || typeof value !== "string" || value.trim().length > 0;
  });
}

/** The opt-in admission rule a request named, if any (#27607). */
function requestedEdgeHunterAdmission(query: ApiRequestOptions["query"] = {}): string | undefined {
  const value = query["admission"];
  return typeof value === "string" ? value.trim().toLowerCase() : undefined;
}

/**
 * An instance that predates admission ignores it and answers the default
 * selection, so an opt-in read requires the echo, as a selected read does.
 */
function requireEdgeHunterAdmissionEcho(envelope: object, admission: string | undefined): void {
  if (admission === undefined) return;
  if (Reflect.get(envelope, "admission") !== admission) {
    throw new InvalidResponseError(200, "Edge Hunter response is missing its admission echo", envelope);
  }
}

function requireEdgeHunterSelectionEcho(envelope: object, axes: ReturnType<typeof requestedEdgeHunterAxes>): void {
  if (axes.length === 0) return;
  const selection: unknown = Reflect.get(envelope, "selection");
  if (typeof selection !== "object" || selection === null || Array.isArray(selection) ||
    axes.some(key => !Object.hasOwn(selection, key))) {
    throw new InvalidResponseError(200, "Selected Edge Hunter response is missing its normalized selection echo", envelope);
  }
}

const EDGE_HUNTER_DEGRADATION_REASONS = new Set<string>([
  "holder_scan_incomplete", "live_source_stale", "directional_unavailable",
  "funnel_unreconciled", "board_live_unavailable", "board_upcoming_unavailable",
  "provider_unavailable", "holder_deadline_unavailable", "holder_computation_unavailable",
  "missing_stored_market", "price_unavailable", "in_play_stale_observed",
  "in_play_directional_unavailable", "internal_unclassified", "board_source_unavailable",
  "board_deadline_unavailable",
]);

function hasEdgeHunterObservationQuality(response: object): boolean {
  const reasons: unknown = Reflect.get(response, "degradation_reasons");
  const coverage: unknown = Reflect.get(response, "coverage");
  const data: unknown = Reflect.get(response, "data");
  const degraded: unknown = Reflect.get(response, "degraded");
  if (!Array.isArray(reasons) || typeof coverage !== "object" || coverage === null ||
    Array.isArray(coverage) || !Array.isArray(data) || degraded !== (reasons.length > 0)) return false;
  if (reasons.some(entry => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return true;
    const reason: unknown = Reflect.get(entry, "reason");
    const sport: unknown = Reflect.get(entry, "sport");
    return typeof reason !== "string" || !EDGE_HUNTER_DEGRADATION_REASONS.has(reason) ||
      !(sport === null || typeof sport === "string");
  })) return false;
  for (const field of ["input_markets", "capacity_limited_markets", "emitted_observations",
    "incomplete_holder_markets", "selected_observations", "returned_observations"] as const) {
    const count: unknown = Reflect.get(coverage, field);
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return false;
  }
  const selected: unknown = Reflect.get(coverage, "selected_observations");
  const returned: unknown = Reflect.get(coverage, "returned_observations");
  return typeof selected === "number" && typeof returned === "number" &&
    returned === data.length && selected >= returned;
}
export type EdgeHunterBoardResult = ClientEnvelope<EdgeHunterBoardResponse> | ApiNotModifiedResponse;
export type EdgeHunterSignalsResult = ClientEnvelope<EdgeHunterSignalsResponse> | ApiNotModifiedResponse;
export type EdgeHunterObservationsResult = ClientEnvelope<EdgeHunterObservationsResponse> | ApiNotModifiedResponse;
export type EdgeHunterAdvancedResult = EdgeHunterSignalsResult | EdgeHunterObservationsResult;
/**
 * What `edgeHunter.get`, `.signals` and `.observations` return: the envelope
 * only (#39039). The board never answers 304; an advanced view answers one
 * only to `If-None-Match`, which those methods turn into a thrown
 * `not_modified` error. `edgeHunter.getConditional` keeps the 304 result.
 */
export type EdgeHunterBoardEnvelope = ClientEnvelope<EdgeHunterBoardResponse>;
export type EdgeHunterSignalsEnvelope = ClientEnvelope<EdgeHunterSignalsResponse>;
export type EdgeHunterObservationsEnvelope = ClientEnvelope<EdgeHunterObservationsResponse>;
/** Full advanced collection envelope for a literal view; excludes conditional 304 results. */
export type EdgeHunterCollection<P extends EdgeHunterAdvancedParams> = P extends EdgeHunterSignalsParams
  ? Exclude<EdgeHunterSignalsResult, ApiNotModifiedResponse>
  : Exclude<EdgeHunterObservationsResult, ApiNotModifiedResponse>;

/** Public wallet facts associated with a recorded pick. */
export type PickQualifyingExpert = NonNullable<PickOfTheDay["qualifying_expert"]>;

/**
 * Tennis tour a competitor belongs to. Only `atp` and `wta` name a gender: the
 * ITF World Tennis Tour runs men's and women's events and the provider does not
 * say which, so `itf` means tennis with gender unknown.
 */
export type TennisTour = "atp" | "wta" | "itf";

/** Typed 304 result returned for a matching `If-None-Match` conditional GET. */
export interface ApiNotModifiedResponse {
  object: "not_modified";
  data: null;
  meta: {
    status: 304;
    etag?: string;
    request_id?: string;
    queryIgnored?: string;
    effectiveQuery?: string;
    queryUnmatched?: string;
    [key: string]: unknown;
  };
}

export type ApiClientResponse<T> = ApiEnvelope<T> | ApiNotModifiedResponse;

// --- Operation-bound types (#16136) ---
//
// Every convenience method, and `call` / `list` given a literal operation id,
// derive their path, query, body and result from `sdk/src/schema.ts`, which
// `scripts/generate-sdk-types.mjs` writes from `openapi.json`. Nothing below
// restates a field the document declares: a spec change regenerates the
// schema and the drift gate fails until it does, so an editor type can no
// longer advertise a field the route does not serve.

/** `etag`, `sandbox` and `status`, lifted by this client onto whichever `meta` the operation declares. */
export type ClientMeta<M> = M & {
  /** Lifted from the `ETag` response header by this client. */
  etag?: string;
  /** `true` when the response carried `X-Oxi-Sandbox: true` (#16138). */
  sandbox?: true;
  /**
   * The HTTP status of the success response, set by this client (#16137).
   *
   * Not every operation answers `200`, and the difference is the answer:
   * `registerAgent` answers `201`, and `submitTraderExport` answers `202`
   * when it queued a new job and `200` when it returned one that already
   * existed. The envelope body is the same shape either way, so without this
   * a caller could not tell a fresh job from a replayed one.
   */
  status?: number;
  /** Lifted from `X-Query-Ignored`: unknown query names the server ignored. */
  queryIgnored?: string;
  /** Lifted from `X-Effective-Query`: the query names and values applied. */
  effectiveQuery?: string;
  /**
   * Lifted from `X-Query-Unmatched` (#33373): applied query names whose value
   * matched nothing the server serves, such as an unserved `sport` on
   * `listGames`, so an empty page is not read as a quiet catalog.
   */
  queryUnmatched?: string;
};

/** Operations whose 200 is the JSON envelope (`object`, `data`, `meta`); the two text bodies and the JSON-RPC post are not. */
export type EnvelopeOperationId = {
  [K in ApiOperationId]: OperationResponse[K] extends {
    object: string;
    data: unknown;
    meta: unknown;
  }
    ? K
    : never;
}[ApiOperationId];

/** Envelope operations that page with the Stripe-style list envelope: `object` assignable from `"list"`, array `data`, and `has_more`. */
export type ListOperationId = {
  [K in EnvelopeOperationId]: OperationResponse[K] extends {
    object: infer O;
    has_more: boolean;
    data: readonly unknown[];
  }
    ? "list" extends O
      ? K
      : never
    : never;
}[EnvelopeOperationId];

/** The operation's documented `meta` type. */
export type OperationMeta<K extends ApiOperationId> = OperationResponse[K] extends {
  meta: infer M;
}
  ? M
  : never;

/**
 * What a 200 resolves to: the operation's own envelope (`object` literal,
 * `data`, every top-level field such as `has_more` or a list's `totals`) with
 * its own `meta` type (`BatchResponseMeta` on a batch, `EventReplayMeta` on
 * the replay, `ResponseMeta` elsewhere) plus this client's lifted `etag` and
 * `sandbox`.
 */
type ClientEnvelope<T> = T extends { meta: infer M }
  ? Omit<T, "meta"> & { meta: ClientMeta<M> }
  : never;
/** Distribute over response variants so view-specific pagination and evidence stay typed. */
export type OperationEnvelope<K extends EnvelopeOperationId> = ClientEnvelope<OperationResponse[K]>;

/** A `call()` result: the envelope, or the typed 304 when `If-None-Match` matched. */
export type OperationResult<K extends EnvelopeOperationId> =
  | OperationEnvelope<K>
  | ApiNotModifiedResponse;

/** One item of a list operation's `data`. */
export type OperationItem<K extends ListOperationId> =
  OperationData[K] extends readonly (infer I)[] ? I : never;

/**
 * `call()` options bound to one operation: `path` is required exactly when
 * the route has path parameters, `query` is the documented query, `body` is
 * required exactly when the operation declares a request body, and the
 * transport options (`signal`, `timeoutMs`, `maxRetries`, `headers`,
 * `idempotencyKey`) are the shared ones.
 */
export type OperationRequestOptions<K extends ApiOperationId> = Omit<
  ApiRequestOptions,
  "path" | "query" | "body"
> &
  (OperationPath[K] extends Record<string, never>
    ? { path?: OperationPath[K] }
    : { path: OperationPath[K] }) & { query?: OperationQuery[K] } & ([
    OperationBody[K],
  ] extends [never]
    ? { body?: never }
    : { body: OperationBody[K] });

/**
 * Whether operation `K` cannot be called without options: it has path
 * parameters or a request body (#16643). For a union of operations it is
 * `true` when any member needs them.
 */
export type OperationRequiresOptions<K extends ApiOperationId> = true extends (
  K extends ApiOperationId
    ? OperationPath[K] extends Record<string, never>
      ? [OperationBody[K]] extends [never]
        ? false
        : true
      : true
    : never
)
  ? true
  : false;

/** The operations that can be called with no options at all. */
export type OptionalInputOperationId = {
  [K in ApiOperationId]: OperationRequiresOptions<K> extends true ? never : K;
}[ApiOperationId];

/**
 * The options argument of a typed overload (#16643): required when the
 * operation has path parameters or a body, optional otherwise, so
 * `client.call("createWebhook")` and `client.list("listWebhookDeliveries")`
 * fail to compile instead of failing at the API.
 */
export type OperationOptionsArgs<K extends ApiOperationId, O> =
  OperationRequiresOptions<K> extends true ? [options: O] : [options?: O];

/**
 * The operation id a LOOSE overload accepts (#16643). A value typed as the
 * whole `ApiOperationId` union (an id chosen at runtime) passes; a literal
 * passes only when the operation needs no options, so a literal with a
 * mandatory path or body cannot fall through to the loose form without them.
 * A caller that names the result type explicitly (`call<T>(...)`) skips the
 * inference this relies on; the runtime still refuses a missing path
 * parameter before any request.
 */
export type RuntimeOperationId<I extends ApiOperationId> = I &
  (ApiOperationId extends I ? unknown : OptionalInputOperationId);

/** A literal Edge Hunter list call must select an advanced view; runtime-chosen ids stay available. */
export type RuntimeListOperationId<I extends ApiOperationId> = RuntimeOperationId<I> &
  ("getEdgeHunter" extends I ? ApiOperationId extends I ? unknown : never : unknown);

/** The transport options a convenience method forwards: everything but the parts it fills itself. */
export type ConvenienceOptions = Omit<ApiRequestOptions, "path" | "query" | "body">;

/** Per-transport knobs `request()` accepts; none of them are a caller's business. */
interface RequestTransport {
  /** Which responses end the retry loop as a success. Default: `ok` or `304`. */
  isSuccess?: (response: Response) => boolean;
  /** The `Accept` header. Default: `application/json`. */
  accept?: string;
  /** Passed to `fetch`; `"manual"` keeps a redirect for the caller to read. */
  redirect?: RequestRedirect;
}

/** Which method reads each kind of success body, named in the error that refuses the wrong one. */
const READER_FOR_KIND: Record<ResponseKind, string> = {
  envelope: "call() or list()",
  text: "text()",
  jsonrpc: "mcp()",
  sse: "streamFeed(), streamFeedResilient() or consumeStreamCheckpointed()",
};

// --- MCP JSON-RPC (#16137) ---

/** The MCP methods `POST /api/v1/mcp` accepts, from the operation's request body. */
export const MCP_METHODS = [
  "initialize",
  "notifications/initialized",
  "notifications/cancelled",
  "ping",
  "tools/list",
  "tools/call",
  "server/discover",
] as const;
export type McpMethod = (typeof MCP_METHODS)[number];

/**
 * One JSON-RPC 2.0 message for `POST /api/v1/mcp`. `jsonrpc` defaults to
 * `"2.0"`. Omit `id` for a notification, which answers an empty `202`.
 */
export interface McpJsonRpcRequest {
  jsonrpc?: "2.0";
  /** Echoed exactly in the response. Omit it on a notification; the server rejects `null` with `-32600`. */
  id?: string | number;
  method: McpMethod;
  params?: Record<string, unknown>;
}

/** The JSON-RPC 2.0 response body, as the operation declares it. */
export type McpJsonRpcResponse = OperationResponse["createMcpJsonRpcResponse"];

/** Options for `mcp()`: the shared transport options plus the two MCP headers. */
export interface McpOptions extends ConvenienceOptions {
  /** Sent as `Mcp-Session-Id`; use the value a previous response returned. */
  sessionId?: string;
  /**
   * Sent as `MCP-Protocol-Version`. Omit it and the server serves
   * `2025-03-26`; an unsupported revision is a `400`.
   */
  protocolVersion?: string;
  /**
   * Choose which toolsets `tools/list` returns: `core` (default when omitted),
   * `all` (all current tools), `full` (every tool including deprecated aliases),
   * or groups such as `games` or `picks`. Sent as the `toolsets` query
   * parameter; it changes no other method. An unknown name comes back as a
   * JSON-RPC `-32602` error that lists the valid ones.
   */
  toolsets?: string | readonly string[];
}

/** What `mcp()` returns: the JSON-RPC response, or the accepted notification. */
export interface McpResult {
  /** `200` for a JSON-RPC response, `202` for an accepted notification. */
  status: 200 | 202;
  /** The JSON-RPC body, or `null` for the empty `202` a notification receives. */
  response: McpJsonRpcResponse | null;
  /** `Mcp-Session-Id`, when the server issued or echoed one. */
  sessionId?: string;
}

function isMcpJsonRpcResponse(body: unknown): body is McpJsonRpcResponse {
  if (typeof body !== "object" || body === null) return false;
  const candidate = body as { jsonrpc?: unknown; id?: unknown };
  return (
    candidate.jsonrpc === "2.0" &&
    (typeof candidate.id === "string" ||
      typeof candidate.id === "number" ||
      candidate.id === null)
  );
}

// --- Export download (#16137) ---

/** The `downloadTraderExport` row of `REDIRECT_OPERATIONS`, as a request target. */
const exportDownloadOperation: ApiClientOperation = {
  method: REDIRECT_OPERATIONS[0].method,
  path: REDIRECT_OPERATIONS[0].path,
  operationId: REDIRECT_OPERATIONS[0].operationId,
  auth: REDIRECT_OPERATIONS[0].auth,
};

/** Where a finished export actually lives, from the `302`'s `Location`. */
export interface TraderExportDownloadTarget {
  /**
   * The presigned object URL. It authorizes itself, so treat it as a
   * credential: never log it and never share it.
   */
  url: string;
  /**
   * When the link stops working, read from the URL's own SigV4
   * `X-Amz-Date` and `X-Amz-Expires`. Absent when the URL does not carry
   * them. Links last at most one hour and cannot outlive artifact retention.
   */
  expiresAt?: string;
}

/** The manifest field used by `downloadTraderExport` when verification is enabled. */
export interface TraderExportDownloadIntegrity {
  algorithm: "sha256";
  expectedSha256: string;
  expectedSizeBytes: number;
}

/** The object response, with what its headers said about the file. */
export interface TraderExportDownload extends TraderExportDownloadTarget {
  /** Not buffered: read `response.body` as a stream. */
  response: Response;
  /** `Content-Length` of the object, or `null` when the store sent none. */
  contentLength: number | null;
  contentType: string | null;
  /** The sanitized basename from `Content-Disposition`, or `null` when absent or invalid. */
  filename: string | null;
  /** The expected content checksum, or `null` when `verifyChecksum` is `false`. */
  integrity: TraderExportDownloadIntegrity | null;
}

export interface TraderExportDownloadOptions extends ConvenienceOptions {
  /**
   * A deadline in ms for the OBJECT fetch, which has none by default: an
   * export can be far larger than a REST read and the 15-second default
   * would cut it off mid-file. `timeoutMs` still bounds the redirect.
   */
  downloadTimeoutMs?: number | null;
  /**
   * Fetch the owner-authorized manifest, enforce `manifest.content_size_bytes`
   * mid-stream before forwarding overflowing chunks, and verify
   * `manifest.content_sha256` before the stream closes. Defaults to `true` on
   * both `downloadTraderExport` and `downloadWhaleDataset`; pass `false` to
   * opt out explicitly.
   */
  verifyChecksum?: boolean;
}

/**
 * Read a presigned URL's own expiry, and refuse a destination that would
 * downgrade the transport. The backend already validates the redirect
 * against its expected R2 origin; this is the client-side half, so a
 * redirect can never move a download onto plain `http:`.
 */
function presignedTarget(location: string): TraderExportDownloadTarget {
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    throw new InvalidResponseError(
      302,
      `The export download redirect is not an absolute URL: ${location}`,
      null,
    );
  }
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && isLoopbackHost(url.hostname))
  ) {
    throw new InvalidResponseError(
      302,
      `Refusing to follow the export download redirect to ${url.origin}: it must use https: (http: is accepted only for a loopback host).`,
      null,
    );
  }
  const signedAt = url.searchParams.get("X-Amz-Date");
  const lifetime = url.searchParams.get("X-Amz-Expires");
  const expiresAt = presignExpiry(signedAt, lifetime);
  return { url: url.toString(), ...(expiresAt ? { expiresAt } : {}) };
}

/** `20260922T101500Z` plus `3600` seconds, as an ISO instant; `null` if either is unreadable. */
function presignExpiry(
  signedAt: string | null,
  lifetimeSeconds: string | null,
): string | null {
  if (!signedAt || !lifetimeSeconds) return null;
  const parsed = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(signedAt);
  const seconds = Number(lifetimeSeconds);
  if (!parsed || !Number.isFinite(seconds) || seconds < 0) return null;
  const [, year, month, day, hour, minute, second] = parsed;
  const signed = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  );
  const expiry = new Date(signed + seconds * 1000);
  return Number.isNaN(expiry.getTime()) ? null : expiry.toISOString();
}

/** Decode a percent-encoded RFC 5987 value, keeping the raw text if malformed. */
function decodeRfc5987Value(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Strip NUL and ASCII control characters (`0x00`-`0x1f`, `0x7f`). */
function stripAsciiControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += value[i];
    }
  }
  return out;
}

/**
 * Reduce a raw `Content-Disposition` filename value to a safe final basename,
 * or `null` if it contains no usable filename component.
 */
function sanitizeDispositionFilename(raw: string): string | null {
  const withoutControls = stripAsciiControlChars(raw);
  const segments = withoutControls.split(/[/\\]/);
  let candidate = segments[segments.length - 1] ?? "";
  for (;;) {
    const next = candidate
      .replace(/\.{2,}/g, ".")
      .replace(/^[\s.]+|[\s.]+$/g, "")
      .replace(/^[a-zA-Z]:/, "");
    if (next === candidate) break;
    candidate = next;
  }
  if (candidate.length === 0 || candidate === "." || candidate === "..") {
    return null;
  }
  return candidate;
}

/**
 * Extract and sanitize the `filename*=` or `filename=` of a `Content-Disposition`
 * header into a safe basename, or return `null` when absent or invalid.
 */
export function filenameFromDisposition(disposition: string | null): string | null {
  if (!disposition) return null;
  // Prefer RFC 5987 `filename*=` when present (RFC 6266 §4.3); only this form is percent-encoded.
  const extMatch = /(?:^|[;\s])filename\*\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(disposition);
  const extRaw = (extMatch?.[1] ?? extMatch?.[2])?.trim();
  if (extRaw) {
    const rfc5987 = /^[^']*'[a-z0-9-]*'(.*)$/i.exec(extRaw);
    const encoded = rfc5987 ? rfc5987[1] : extRaw;
    if (encoded !== undefined && encoded.length > 0) {
      const sanitized = sanitizeDispositionFilename(decodeRfc5987Value(encoded));
      if (sanitized !== null) return sanitized;
    }
  }
  // Plain `filename=` is literal (not percent-encoded), so keep `%` untouched.
  const quoted = /(?:^|[;\s])filename\s*=\s*"([^"]*)"/i.exec(disposition);
  if (quoted?.[1] !== undefined) {
    return quoted[1].length > 0 ? sanitizeDispositionFilename(quoted[1]) : null;
  }
  const bare = /(?:^|[;\s])filename\s*=\s*([^;]+)/i.exec(disposition);
  const bareFilename = bare?.[1]?.trim();
  return bareFilename ? sanitizeDispositionFilename(bareFilename) : null;
}

/** Shared paging params accepted by Stripe-style list endpoints. */
export interface ListParams {
  limit?: number;
  cursor?: string;
  offset?: number;
  [key: string]: ApiQueryValue;
}

/** `GET /api/v1/leaderboard` -> parameters -> strategy (`web/public/api/v1/openapi.json`). */
export const LEADERBOARD_STRATEGIES = [
  "category_focused",
  "diversified",
  "high_activity",
  "mixed",
  "two_sided",
  "unclassified",
] as const;
export type LeaderboardStrategy = (typeof LEADERBOARD_STRATEGIES)[number];

/** `GET /api/v1/leaderboard` and `/api/v1/leaderboard/sports/{sport}` -> parameters -> execution_mode (#37269). */
export const LEADERBOARD_EXECUTION_MODES = [
  "pregame_directional",
  "in_play",
  "two_sided",
  "endgame_harvester",
  "mixed",
] as const satisfies readonly ExecutionModeKind[];

export type LeaderboardExecutionModeInput = ExecutionModeKind | readonly ExecutionModeKind[];

/**
 * Query parameters for `GET /api/v1/leaderboard`, from the operation
 * (#16136). The board has no `min_grade`: it only holds S, A, and B traders,
 * and the backend drops an unknown query key instead of rejecting it
 * (#10642), which is why the type now refuses one.
 */
export type LeaderboardListParams = Omit<OperationQuery["listLeaderboard"], "execution_mode"> & {
  /** Filter by deterministic execution mode over 5+ settled sports and esports $20+ sample markets (#37269). */
  execution_mode?: LeaderboardExecutionModeInput;
  /** Camel-case alias for `execution_mode`, normalized to `execution_mode` on the wire (#37269). */
  executionMode?: LeaderboardExecutionModeInput;
};

/** Query parameters for `GET /api/v1/leaderboard/sports/{sport}` (#37269). */
export type SportLeaderboardParams = Omit<OperationQuery["getSportLeaderboard"], "execution_mode"> & {
  /** Filter rows by deterministic execution mode over 5+ settled sports and esports $20+ sample markets (#37269). */
  execution_mode?: LeaderboardExecutionModeInput;
  /** Camel-case alias for `execution_mode`, normalized to `execution_mode` on the wire (#37269). */
  executionMode?: LeaderboardExecutionModeInput;
};

const NON_EMPTY_ARRAY_QUERY_KEYS: ReadonlySet<string> = new Set([
  "wallet",
  "wallet[]",
  "execution_mode",
  "execution_mode[]",
  "executionMode",
  "condition_ids",
  "condition_ids[]",
  "stat",
  "stat[]",
  "sports",
  "sports[]",
  "leagues",
  "leagues[]",
  "market_types",
  "market_types[]",
  "event_slugs",
  "event_slugs[]",
  "series_slugs",
  "series_slugs[]",
]);

function normalizeExecutionModeQuery<
  T extends { execution_mode?: LeaderboardExecutionModeInput; executionMode?: LeaderboardExecutionModeInput },
>(params: T): Omit<T, "execution_mode" | "executionMode"> & { execution_mode?: ExecutionModeKind[] } {
  const { execution_mode, executionMode, ...rest } = params;
  if (Array.isArray(execution_mode) && execution_mode.length === 0) {
    throw new TypeError("execution_mode filter must not be an empty array");
  }
  if (Array.isArray(executionMode) && executionMode.length === 0) {
    throw new TypeError("executionMode filter must not be an empty array");
  }
  if (execution_mode === undefined && executionMode === undefined) {
    return rest;
  }
  const toArray = (value: LeaderboardExecutionModeInput | undefined): readonly ExecutionModeKind[] =>
    value === undefined ? [] : typeof value === "string" ? [value] : value;
  return { ...rest, execution_mode: [...toArray(execution_mode), ...toArray(executionMode)] };
}

/** Query parameters for `GET /api/v1/leaderboard/trending`. */
export type TrendingWalletsParams = OperationQuery["listTrendingWallets"];

/** Query parameters of the V1 large-trade list (#16304). */
export type LargeTradeListParams = OperationQuery["listLargeTrades"];

/** Query parameters of the V1 historical large-trade replay (#16304). */
export type LargeTradeHistoryParams = OperationQuery["listLargeTradeHistory"];

/** Query parameters of `GET /api/v1/positions`. */
export type PositionsListParams = OperationQuery["listPositions"];

/** Query parameters of `GET /api/v1/combos/fills`. */
export type ComboFillsParams = OperationQuery["listComboFills"];

/** Query parameters of `GET /api/v1/large-positions`. */
export type LargePositionsListParams = OperationQuery["listLargePositions"];

/** Query parameters of `GET /api/v1/markets/sharp-money-flows`. */
export type SharpMoneyFlowsParams = OperationQuery["listSharpMoneyFlows"];

/** Query parameters of `GET /api/v1/suspicious-trades`: `min_suspicion` and `severity`, not a grade; `sort: "recent"` lists the newest flag first. */
export type SuspiciousTradesListParams = OperationQuery["listSuspiciousTrades"];

/** Query parameters of `GET /api/v1/markets/explore`. */
export type ExploreMarketsParams = OperationQuery["exploreMarkets"];

/** Query parameters of `GET /api/v1/pick-of-the-day` (#37506). */
export type PickOfTheDayParams = OperationQuery["getPickOfTheDay"];

/** Query parameters of {@link OxinsiderApiClient.getPickOfTheDayForDate} (#37506). */
export type PickOfTheDayForDateParams = Omit<OperationQuery["getPickOfTheDay"], "date">;

/** Query parameters of `GET /api/v1/pick-of-the-day/archive` (#37506). */
export type PickOfTheDayArchiveParams = OperationQuery["getPickOfTheDayArchive"];

/** Query parameters of `GET /api/v1/pick-of-the-day/stats` (#37506). */
export type PickOfTheDayStatsParams = OperationQuery["getPickOfTheDayStats"];

/** Query parameters of `GET /api/v1/pick-of-the-day/ledger` (#37644). */
export type PickOfTheDayLedgerParams = OperationQuery["getPickOfTheDayLedger"];

/** Query parameters of `GET /api/v1/pick-of-the-day/picks/{pick_id}/wallets/{address}/markets` (#37506). */
export type PickOfTheDayWalletMarketsParams = OperationQuery["getPickOfTheDayWalletMarkets"];

const CONVENIENCE_OPTION_KEYS: ReadonlySet<string> = new Set([
  "headers",
  "strictQuery",
  "signal",
  "timeoutMs",
  "maxRetries",
  "idempotencyKey",
]);

function splitConvenienceParams<P extends object>(
  paramsOrOptions: P | ConvenienceOptions | undefined,
  options: ConvenienceOptions | undefined,
): { params: P | undefined; options: ConvenienceOptions } {
  if (options !== undefined) {
    return { params: paramsOrOptions as P | undefined, options };
  }
  if (paramsOrOptions === undefined) {
    return { params: undefined, options: {} };
  }
  const keys = Object.keys(paramsOrOptions);
  if (keys.length === 0) {
    return { params: undefined, options: {} };
  }
  if (keys.every((key) => CONVENIENCE_OPTION_KEYS.has(key))) {
    return { params: undefined, options: paramsOrOptions };
  }
  return { params: paramsOrOptions as P, options: {} };
}

/**
 * Body-level `expand` values of `POST /api/v1/traders/batch`. The type is the
 * operation's own body (`OperationBody["batchGetTraders"]["expand"]`); the
 * const is the same list as a runtime value for a caller that iterates it.
 */
export const BATCH_TRADER_EXPANSIONS = [
  "strategy",
  "categories",
  "quant_metrics",
  "trust",
] as const satisfies readonly BatchTraderExpand[];
export type BatchTraderExpand = NonNullable<OperationBody["batchGetTraders"]["expand"]>[number];

/**
 * Options for `batchGetTraders`. The body is built from the positional
 * `traders` array and `expand`, so `body` is not accepted here.
 */
export interface BatchGetTradersOptions extends ConvenienceOptions {
  /** Shared expand flags applied to every trader item; sent as the body's `expand`. */
  expand?: OperationBody["batchGetTraders"]["expand"];
}

const operationsById = new Map<ApiOperationId, ApiClientOperation>(
  API_CLIENT_OPERATIONS.map((operation) => [operation.operationId, operation]),
);

export class OxinsiderApiClient {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly sandbox: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number | null;
  private readonly maxRetries: number;

  /** Max-only Edge Hunter board and full ranked/observation collection views. */
  readonly edgeHunter = {
    get: this.getEdgeHunterEnvelope.bind(this),
    /** Conditional reads are supported only by the advanced snapshot views. */
    getConditional: this.getAdvancedEdgeHunter.bind(this),
    signals: (
      params: Omit<EdgeHunterSignalsParams, "view"> = {},
      options: ConvenienceOptions = {},
    ): Promise<EdgeHunterSignalsEnvelope> =>
      this.getEdgeHunterEnvelope({ ...params, view: "signals" }, options),
    observations: (
      params: Omit<EdgeHunterObservationsParams, "view">,
      options: ConvenienceOptions = {},
    ): Promise<EdgeHunterObservationsEnvelope> =>
      this.getEdgeHunterEnvelope({ ...params, view: "observations" }, options),
  };

  private getEdgeHunterEnvelope(params?: EdgeHunterBoardParams, options?: ConvenienceOptions): Promise<EdgeHunterBoardEnvelope>;
  private getEdgeHunterEnvelope(params: EdgeHunterSignalsParams, options?: ConvenienceOptions): Promise<EdgeHunterSignalsEnvelope>;
  private getEdgeHunterEnvelope(params: EdgeHunterObservationsParams, options?: ConvenienceOptions): Promise<EdgeHunterObservationsEnvelope>;
  private getEdgeHunterEnvelope(params: EdgeHunterParams, options?: ConvenienceOptions): Promise<OperationEnvelope<"getEdgeHunter">>;
  private async getEdgeHunterEnvelope(params: EdgeHunterParams = {}, options: ConvenienceOptions = {}): Promise<OperationEnvelope<"getEdgeHunter">> {
    const response = await this.getEdgeHunter(params, options);
    if (isApiNotModifiedResponse(response)) {
      throw notModifiedError(
        "edgeHunter received a 304 not_modified. get, signals and observations return the envelope only; send If-None-Match through edgeHunter.getConditional to get the typed not_modified result.",
        response.meta,
      );
    }
    return response;
  }

  private getEdgeHunter(params?: EdgeHunterBoardParams, options?: ConvenienceOptions): Promise<EdgeHunterBoardResult>;
  private getEdgeHunter(params: EdgeHunterSignalsParams, options?: ConvenienceOptions): Promise<EdgeHunterSignalsResult>;
  private getEdgeHunter(params: EdgeHunterObservationsParams, options?: ConvenienceOptions): Promise<EdgeHunterObservationsResult>;
  private getEdgeHunter(params: EdgeHunterParams, options?: ConvenienceOptions): Promise<OperationResult<"getEdgeHunter">>;
  private async getEdgeHunter(params: EdgeHunterParams = {}, options: ConvenienceOptions = {}): Promise<OperationResult<"getEdgeHunter">> {
    const request: OperationRequestOptions<"getEdgeHunter"> = { ...options, query: params };
    const response: OperationResult<"getEdgeHunter"> = await this.call("getEdgeHunter", request);
    if (isApiNotModifiedResponse(response)) return response;
    const view = params.view ?? "board";
    const meta = response.meta;
    const validMeta = typeof meta === "object" && meta !== null && !Array.isArray(meta) &&
      typeof meta.request_id === "string" && typeof meta.cached === "boolean" &&
      typeof meta.cost === "number" && Number.isInteger(meta.cost);
    if (validMeta && view === "board") {
      if (response.object === "edge_hunter") return response;
    } else if (validMeta && response.object === "list" && response.view === view &&
      Array.isArray(response.data) && typeof response.has_more === "boolean") {
      if (response.view === "signals" && (response.next_cursor === undefined ||
        typeof response.next_cursor === "string")) return response;
      if (response.view === "observations" && (response.next_cursor === null ||
        typeof response.next_cursor === "string") && typeof response.snapshot_as_of === "string" &&
        typeof response.degraded === "boolean" && typeof response.funnel === "object" &&
        response.funnel !== null && !Array.isArray(response.funnel) &&
        Array.isArray(response.funnel.sports) && hasEdgeHunterObservationQuality(response)) return response;
    }
    throw new InvalidResponseError(200, `Edge Hunter ${view} response does not match its documented envelope`, response);
  }

  private getAdvancedEdgeHunter(params: EdgeHunterSignalsParams, options?: ConvenienceOptions): Promise<EdgeHunterSignalsResult>;
  private getAdvancedEdgeHunter(params: EdgeHunterObservationsParams, options?: ConvenienceOptions): Promise<EdgeHunterObservationsResult>;
  private getAdvancedEdgeHunter(params: EdgeHunterAdvancedParams, options?: ConvenienceOptions): Promise<EdgeHunterAdvancedResult>;
  private async getAdvancedEdgeHunter(params: EdgeHunterAdvancedParams, options: ConvenienceOptions = {}): Promise<EdgeHunterAdvancedResult> {
    if (params.view !== "signals" && params.view !== "observations") {
      throw new TypeError("Edge Hunter conditional reads require view signals or observations");
    }
    const response = await this.getEdgeHunter(params, options);
    if (isApiNotModifiedResponse(response) || response.object === "list") return response;
    throw new InvalidResponseError(200, "Edge Hunter advanced response must be a list envelope", response);
  }

  /** Polymarket combo fills, live count, and one combo's observed details. */
  readonly combos = {
    /** Recent pages use next_cursor; ranked pages use next_offset. */
    fills: (params: ComboFillsParams = {}, options: ConvenienceOptions = {}) =>
      this.list("listComboFills", { ...options, query: params }),
    summary: (options: ConvenienceOptions = {}): Promise<OperationEnvelope<"getCombosSummary">> => this.callEnvelope("getCombosSummary", options),
    get: (
      conditionId: OperationPath["getCombo"]["condition_id"],
      options: ConvenienceOptions = {},
    ): Promise<OperationEnvelope<"getCombo">> => this.callEnvelope("getCombo", { ...options, path: { condition_id: conditionId } }),
  };

  /**
   * A client for the sandbox server (#16138): `SANDBOX_BASE_URL`, no
   * credential needed, example data only, never production data. The same
   * as `new OxinsiderApiClient({ ...options, sandbox: true })`; pass a
   * sandbox key (`oxi_sk_test_*`) as `apiKey` to have it checked.
   *
   * @example
   * const sandbox = OxinsiderApiClient.sandbox();
   * const board = await sandbox.listLeaderboard({ limit: 5 }); // no key
   * board.meta?.sandbox; // true
   */
  static sandbox(
    options: Omit<ApiClientOptions, "sandbox"> = {},
  ): OxinsiderApiClient {
    return new OxinsiderApiClient({ ...options, sandbox: true });
  }

  constructor(options: ApiClientOptions = {}) {
    this.sandbox = options.sandbox === true;
    const base = assertTrustedBaseUrl(
      options.baseUrl ?? (this.sandbox ? SANDBOX_BASE_URL : DEFAULT_BASE_URL),
    );
    this.baseUrl = normalizeBaseUrl(base);
    const apiKey = normalizeApiKey(options.apiKey);
    if (this.sandbox && apiKey?.startsWith(LIVE_KEY_PREFIX)) {
      // The sandbox needs no credential and ignores a live key, so the only
      // effect of sending one is a secret on the wire for nothing.
      throw new Error(
        "Refusing to send a live API key (oxi_sk_live_*) to the sandbox: omit apiKey, or pass a sandbox key (oxi_sk_test_*) from POST /api/v1/agents/register.",
      );
    }
    this.apiKey = apiKey;
    this.timeoutMs = assertTimeoutMs(
      options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs,
      "timeoutMs",
    );
    this.maxRetries = assertRetryCount(
      options.maxRetries ?? DEFAULT_MAX_RETRIES,
      "maxRetries",
    );
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new Error(
        "No fetch implementation available. Pass `fetch` in OxinsiderApiClient options or run on Node 22+ / a fetch-capable runtime.",
      );
    }
    // Bind so a passed-through `globalThis.fetch` keeps its receiver.
    this.fetchImpl = fetchImpl.bind(globalThis);
  }

  /**
   * Execute an envelope operation by id. Throws the matching
   * `OxinsiderApiError` subclass on a non-2xx response, returns a typed
   * `not_modified` result for a 304, and otherwise returns the operation's
   * own `{ object, data, meta, ... }` envelope (#16136): `path` is required
   * exactly when the route has path parameters, `query` and `body` are the
   * documented ones, and `data` and `meta` are the operation's types.
   *
   * @example
   * const trader = await client.call("getTrader", { path: { address } });
   * if (trader.object === "trader") trader.data.grade; // typed
   */
  call<K extends EnvelopeOperationId>(
    operationId: K,
    ...options: OperationOptionsArgs<K, OperationRequestOptions<K>>
  ): Promise<OperationResult<K>>;
  /**
   * The untyped form, for an operation chosen at runtime or a caller that
   * asserts the shape itself with `T`: loose `path`, `query` and `body`, and
   * the generic `{ object, data, meta? }` envelope back. Every convenience
   * method uses the typed form above; reach for this one only when the
   * operation id is not a literal.
   */
  call<T = unknown, I extends ApiOperationId = ApiOperationId>(
    operationId: RuntimeOperationId<I>,
    options?: ApiRequestOptions,
  ): Promise<ApiClientResponse<T>>;
  // The implementation signature is what both overloads narrow; `unknown`
  // here is the widest return both can refine, not a shape a caller sees.
  async call(
    operationId: ApiOperationId,
    options: ApiRequestOptions = {},
  ): Promise<unknown> {
    const operation = this.resolveOperation(operationId, "envelope");
    return this.request(operation, options, async (response) => {
      if (response.status === 304) {
        return notModifiedResponse(response);
      }
      const envelope = await parseJson(response);
      if (isApiEnvelope<unknown>(envelope)) {
        if (operationId === "getEdgeHunter") {
          requireEdgeHunterSelectionEcho(envelope, requestedEdgeHunterAxes(options.query));
          requireEdgeHunterAdmissionEcho(envelope, requestedEdgeHunterAdmission(options.query));
          if (options.query?.["view"] === "observations" && !hasEdgeHunterObservationQuality(envelope)) {
            throw new InvalidResponseError(response.status,
              "Edge Hunter observations response is missing valid snapshot quality evidence", envelope);
          }
        }
        const etag = response.headers.get("etag");
        const sandbox = response.headers.get("x-oxi-sandbox") === "true";
        const queryIgnored = response.headers.get("x-query-ignored");
        const effectiveQuery = response.headers.get("x-effective-query");
        const queryUnmatched = response.headers.get("x-query-unmatched");
        // Only ADD to a meta the server actually sent. The contract makes
        // `meta` required on every envelope, so synthesizing one from `?? {}`
        // would hand a caller a `ResponseMeta` missing its required fields --
        // which is what the hand-written type hid before #14278. `status` is
        // always lifted (#16137): `201` and `202` are load-bearing on
        // `registerAgent` and `submitTraderExport`, and a caller cannot read
        // them off a body that looks identical to a 200.
        if (envelope.meta) {
          envelope.meta = {
            ...envelope.meta,
            status: response.status,
            ...(etag ? { etag } : {}),
            ...(sandbox ? { sandbox: true as const } : {}),
            ...(queryIgnored ? { queryIgnored } : {}),
            ...(effectiveQuery ? { effectiveQuery } : {}),
            ...(queryUnmatched ? { queryUnmatched } : {}),
          };
        }
        return envelope;
      }
      throw new OxinsiderApiError(response.status, envelope);
    });
  }

  /**
   * `call()` for a convenience method: the envelope, never the 304 shape
   * (#39039). Only a caller that sends `If-None-Match` can get a 304, and the
   * SDK never sends it on its own, so typing every convenience read as
   * envelope-or-304 made `data` nullable for every caller under `strict`.
   * A 304 here throws, as `list()` does; `call()` and the `...Conditional`
   * methods keep the typed `not_modified` result for conditional reads.
   */
  private async callEnvelope<K extends EnvelopeOperationId>(
    operationId: K,
    ...options: OperationOptionsArgs<K, OperationRequestOptions<K>>
  ): Promise<OperationEnvelope<K>> {
    const result = await this.call(operationId, ...options);
    // `isNotModified`, not the generic `isApiNotModifiedResponse`: with `K`
    // unresolved, the generic guard narrows to an `Extract` that has no `meta`.
    if (isNotModified(result)) {
      throw notModifiedError(
        `${operationId} received a 304 not_modified. A convenience method returns the envelope only; send If-None-Match through call("${operationId}", ...) to get the typed not_modified result.`,
        result.meta,
      );
    }
    return result;
  }

  /**
   * Read a `text/*` operation's body as a string (#16137).
   *
   * `getTraderContextMarkdown` and `getMarketContextMarkdown` answer
   * `text/markdown`, which `call()` used to parse as JSON and then reject as
   * an invalid 200. Authentication, the request deadline, retries and the
   * typed error hierarchy are the same as `call()`; only the body differs.
   *
   * @example
   * const md = await client.text("getTraderContextMarkdown", { path: { address } });
   */
  text<K extends TextOperationId>(
    operationId: K,
    ...options: OperationOptionsArgs<K, OperationRequestOptions<K>>
  ): Promise<string>;
  /** The untyped form, for an operation id chosen at runtime. */
  text<I extends ApiOperationId = ApiOperationId>(
    operationId: RuntimeOperationId<I>,
    options?: ApiRequestOptions,
  ): Promise<string>;
  async text(
    operationId: ApiOperationId,
    options: ApiRequestOptions = {},
  ): Promise<string> {
    const operation = this.resolveOperation(operationId, "text");
    return this.request(
      operation,
      options,
      async (response) => readResponseText(response),
      { accept: "text/markdown, text/plain;q=0.9, */*;q=0.1" },
    );
  }

  /**
   * Post one MCP JSON-RPC 2.0 message to `POST /api/v1/mcp` (#16137).
   *
   * The endpoint answers a JSON-RPC envelope, not the `{ object, data, meta }`
   * envelope every other operation uses, so `call()` refuses it. A request
   * (one carrying `id`) comes back as `status: 200` with `response` set; a
   * supported notification (no `id`) comes back as `status: 202` with
   * `response: null`, which is the empty body the server sends. A JSON-RPC
   * `error` member is a protocol-level failure and is RETURNED, not thrown:
   * only a non-2xx HTTP status throws, because an unknown tool is an answer
   * and a revoked credential is not.
   *
   * The request is never retried: `tools/call` can have an effect, and the
   * endpoint honours no `Idempotency-Key`.
   *
   * @example
   * // Defaults to the core toolset.
   * const listed = await client.mcp({ method: "tools/list", id: 1 });
   * listed.response?.result;
   * // Expand to every current tool, or pass "full" to add the deprecated aliases.
   * const all = await client.mcp({ method: "tools/list", id: 2 }, { toolsets: "all" });
   */
  async mcp(
    request: McpJsonRpcRequest,
    options: McpOptions = {},
  ): Promise<McpResult> {
    // `initialize`, `ping`, `tools/list`, `server/discover` and the
    // notifications need no credential (`backend/src/mcp/mod.rs`); only
    // `tools/call` does, so the local credential check is per method (#16686).
    // A configured key is still sent on every method.
    const operation = this.resolveOperation(
      "createMcpJsonRpcResponse",
      "jsonrpc",
      !isKeylessMcpMethod(request.method),
    );
    const { sessionId, protocolVersion, toolsets, ...transportOptions } = options;
    const query =
      toolsets === undefined
        ? undefined
        : { toolsets: typeof toolsets === "string" ? toolsets : toolsets.join(",") };
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.headers ?? {})) {
      const lower = key.toLowerCase();
      if (lower === "mcp-session-id" || lower === "mcp-protocol-version") {
        if (/\p{Cc}/u.test(value)) {
          throw new Error(`${key} must not contain control characters.`);
        }
        headers[lower] = value;
      } else {
        headers[key] = value;
      }
    }
    if (sessionId !== undefined) {
      if (/\p{Cc}/u.test(sessionId)) {
        throw new Error("Mcp-Session-Id must not contain control characters.");
      }
      headers["mcp-session-id"] = sessionId;
    }
    if (protocolVersion !== undefined) {
      if (/\p{Cc}/u.test(protocolVersion)) {
        throw new Error("MCP-Protocol-Version must not contain control characters.");
      }
      headers["mcp-protocol-version"] = protocolVersion;
    }
    // Set after the spread: an explicit `jsonrpc: undefined` would otherwise
    // drop the field and the server would answer 400 (#16686).
    const body: McpJsonRpcRequest = { ...request, jsonrpc: "2.0" };
    return this.request(
      operation,
      { ...transportOptions, headers, body, maxRetries: 0, ...(query ? { query } : {}) },
      async (response) => {
        const sessionId = response.headers.get("mcp-session-id");
        const result: McpResult = {
          status: response.status === 202 ? 202 : 200,
          response: null,
          ...(sessionId ? { sessionId } : {}),
        };
        if (response.status === 202) return result;
        const parsed = await parseJson(response);
        if (!isMcpJsonRpcResponse(parsed)) {
          throw new InvalidResponseError(
            response.status,
            "POST /api/v1/mcp returned a body that is not a JSON-RPC 2.0 response: expected an object with jsonrpc \"2.0\" and an id.",
            parsed,
          );
        }
        result.response = parsed;
        return result;
      },
    );
  }

  /** Submit a bounded cross-market snapshot; repeated identical live requests reuse it. */
  submitWhaleDataset(body: OperationBody["submitWhaleDataset"], options: ConvenienceOptions = {}): Promise<OperationEnvelope<"submitWhaleDataset">> {
    return this.callEnvelope("submitWhaleDataset", { ...options, body });
  }

  getWhaleDatasetStatus(jobId: number, options: ConvenienceOptions = {}): Promise<OperationEnvelope<"getWhaleDatasetStatus">> {
    return this.callEnvelope("getWhaleDatasetStatus", { ...options, path: { job_id: jobId } });
  }

  cancelWhaleDataset(jobId: number, options: ConvenienceOptions = {}): Promise<OperationEnvelope<"cancelWhaleDataset">> {
    return this.callEnvelope("cancelWhaleDataset", { ...options, path: { job_id: jobId } });
  }

  /** Resolve only the signed URL. Never log it or forward API credentials to storage. */
  async getWhaleDatasetDownloadUrl(jobId: number, options: ConvenienceOptions = {}): Promise<TraderExportDownloadTarget> {
    if (!this.apiKey && !this.sandbox) {
      throw new Error("downloadWhaleDataset requires an API key (oxi_sk_*)");
    }
    return this.request(
      { method: "GET", path: "/api/v1/datasets/whale-trades/{job_id}/download", operationId: "downloadWhaleDataset", auth: "bearer" },
      { ...options, path: { job_id: jobId } },
      async (response) => {
        if (response.type === "opaqueredirect" || response.status === 0) {
          throw new InvalidResponseError(
            302,
            "This runtime hides redirect targets: fetch with redirect: \"manual\" returned an opaque redirect, so the presigned download URL cannot be read. Run the dataset download from a server runtime (Node 22+, Deno, Bun, a Worker).",
            null,
          );
        }
        const location = response.headers.get("location");
        if (!location) {
          throw new InvalidResponseError(
            response.status,
            "GET /api/v1/datasets/whale-trades/{job_id}/download answered a redirect with no Location header.",
            null,
          );
        }
        return presignedTarget(location);
      },
      {
        isSuccess: (response) =>
          response.status === 302 || response.type === "opaqueredirect",
        redirect: "manual",
      },
    );
  }

  /** Stream decoded NDJSON, enforcing manifest byte size mid-stream and SHA-256 at EOF. */
  async downloadWhaleDataset(jobId: number, options: TraderExportDownloadOptions = {}): Promise<TraderExportDownload> {
    const { downloadTimeoutMs, verifyChecksum = true, ...requestOptions } = options;
    let verification: ExportVerification | undefined;
    let target: TraderExportDownloadTarget;
    if (verifyChecksum) {
      const [status, resolvedTarget] = await Promise.all([
        // call(), not getWhaleDatasetStatus(), so a 304 reaches the specific
        // error below instead of the convenience method's generic one.
        this.call("getWhaleDatasetStatus", { ...requestOptions, path: { job_id: jobId } }),
        this.getWhaleDatasetDownloadUrl(jobId, requestOptions),
      ]);
      if (isApiNotModifiedResponse(status)) {
        throw new InvalidResponseError(
          304,
          `Dataset job ${String(jobId)} status was not modified, so its manifest could not be verified. Omit If-None-Match when verifyChecksum is enabled.`,
          status,
        );
      }
      if (status.data.status !== "ready" || !status.data.artifact?.manifest) {
        throw new InvalidResponseError(200, "Dataset has no ready manifest; follow next_action on the status resource.", status);
      }
      verification = exportVerificationFromManifest(jobId, status.data.artifact.manifest, status);
      target = resolvedTarget;
    } else {
      target = await this.getWhaleDatasetDownloadUrl(jobId, requestOptions);
    }
    return this.downloadExportObject(target, {
      ...(downloadTimeoutMs === undefined ? {} : { downloadTimeoutMs }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }, verification, (status) => new InvalidResponseError(
      status, "Dataset signed URL failed; request a fresh download URL.", null,
    ));
  }

  /**
   * Read the owner-authorized lifecycle and artifact manifest for one export
   * job. The manifest is immutable for the artifact; the download URL remains
   * temporary and is resolved separately.
   */
  getTraderExportStatus(
    address: OperationPath["getTraderExportStatus"]["address"],
    jobId: OperationQuery["getTraderExportStatus"]["job_id"],
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getTraderExportStatus">> {
    return this.callEnvelope("getTraderExportStatus", {
      ...options,
      path: { address },
      query: { job_id: jobId },
    });
  }

  /**
   * Resolve the presigned object URL behind `GET /api/v1/trader/{address}/export/download`
   * without downloading anything (#16137).
   *
   * The route answers `302` with a `Location`, which `call()` treats as an
   * error. This reads the redirect target and stops there, so a caller can
   * hand the URL to a download manager or a browser. The returned URL is a
   * bearer credential in itself: anyone holding it can read the file until it
   * expires, so do not log it.
   *
   * Browser caveat: `fetch` with `redirect: "manual"` yields an opaque
   * redirect whose `Location` no script can read. The method says so rather
   * than guessing a URL; run the download from a server runtime.
   */
  async getTraderExportDownloadUrl(
    address: OperationPath["getTraderExportStatus"]["address"],
    jobId: OperationQuery["getTraderExportStatus"]["job_id"],
    options: ConvenienceOptions = {},
  ): Promise<TraderExportDownloadTarget> {
    const operation = exportDownloadOperation;
    if (!this.apiKey && !this.sandbox) {
      throw new Error("downloadTraderExport requires an API key (oxi_sk_*)");
    }
    return this.request(
      operation,
      { ...options, path: { address }, query: { job_id: jobId } },
      async (response) => {
        if (response.type === "opaqueredirect" || response.status === 0) {
          throw new InvalidResponseError(
            302,
            "This runtime hides redirect targets: fetch with redirect: \"manual\" returned an opaque redirect, so the presigned download URL cannot be read. Run the export download from a server runtime (Node 22+, Deno, Bun, a Worker).",
            null,
          );
        }
        const location = response.headers.get("location");
        if (!location) {
          throw new InvalidResponseError(
            response.status,
            "GET /api/v1/trader/{address}/export/download answered a redirect with no Location header.",
            null,
          );
        }
        return presignedTarget(location);
      },
      {
        // The 302 IS the success here, so it must not enter the error path.
        isSuccess: (response) =>
          response.status === 302 || response.type === "opaqueredirect",
        redirect: "manual",
      },
    );
  }

  /**
   * Download a finished export (#16137): resolve the `302`, then fetch the
   * object store directly.
   *
   * The second request carries NO headers at all, so the live API key never
   * reaches the object store; the presigned URL is its own credential. Storage
   * redirects are refused (`redirect: "manual"`). The body is not buffered --
   * read `response.body` as a stream and stage to a temporary file before
   * committing, discarding the partial file if `ExportIntegrityError` is thrown.
   *
   * `verifyChecksum` defaults to `true`: the SDK fetches the artifact manifest,
   * enforces `content_size_bytes` mid-stream before forwarding overflowing
   * chunks, and verifies `content_sha256` before the stream closes. Pass
   * `{ verifyChecksum: false }` to opt out explicitly.
   *
   * There is no default deadline on the object fetch, like the lifetime of
   * an established `streamFeed`: a multi-gigabyte export would fail the
   * 15-second REST default halfway through. Pass `signal` to cancel it, or `downloadTimeoutMs` for
   * a deadline of your own. `timeoutMs` still bounds the redirect request.
   *
   * @example
   * const { response, filename } = await client.downloadTraderExport(address, jobId);
   * const dest = filename ?? "export.json";
   * const part = `${dest}.part`;
   * try {
   *   await pipeline(Readable.fromWeb(response.body), createWriteStream(part));
   *   await rename(part, dest);
   * } catch (err) {
   *   await unlink(part).catch(() => {});
   *   throw err;
   * }
   */
  async downloadTraderExport(
    address: OperationPath["getTraderExportStatus"]["address"],
    jobId: OperationQuery["getTraderExportStatus"]["job_id"],
    options: TraderExportDownloadOptions = {},
  ): Promise<TraderExportDownload> {
    const {
      verifyChecksum = true,
      downloadTimeoutMs,
      ...requestOptions
    } = options;
    let verification: ExportVerification | undefined;
    let target: TraderExportDownloadTarget;
    if (verifyChecksum) {
      const [status, resolvedTarget] = await Promise.all([
        // call(), not getTraderExportStatus(), so a 304 reaches the specific
        // error below instead of the convenience method's generic one.
        this.call("getTraderExportStatus", {
          ...requestOptions,
          path: { address },
          query: { job_id: jobId },
        }),
        this.getTraderExportDownloadUrl(address, jobId, requestOptions),
      ]);
      if (isApiNotModifiedResponse(status)) {
        throw new InvalidResponseError(
          304,
          `Export job ${String(jobId)} status was not modified, so its manifest could not be verified. Omit If-None-Match when verifyChecksum is enabled.`,
          status,
        );
      }
      if (status.data.status !== "ready" || !status.data.artifact?.manifest) {
        throw new InvalidResponseError(
          200,
          `Export job ${String(jobId)} did not return a ready artifact manifest, so verifyChecksum cannot verify the download. Wait for status=ready, request a fresh export, or pass verifyChecksum: false to opt out.`,
          status,
        );
      }
      verification = exportVerificationFromManifest(jobId, status.data.artifact.manifest, status);
      target = resolvedTarget;
    } else {
      target = await this.getTraderExportDownloadUrl(
        address,
        jobId,
        requestOptions,
      );
    }
    return this.downloadExportObject(target, {
      ...(downloadTimeoutMs === undefined ? {} : { downloadTimeoutMs }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }, verification, (status) => new InvalidResponseError(
      status,
      `The presigned export URL answered ${status}. Links last at most one hour and cannot outlive artifact retention. Request a fresh link with getTraderExportDownloadUrl; if the job is expired, submit a new export.`,
      null,
    ));
  }

  private async downloadExportObject(
    target: TraderExportDownloadTarget,
    options: TraderExportDownloadOptions,
    verification: ExportVerification | undefined,
    statusError: (status: number) => InvalidResponseError,
  ): Promise<TraderExportDownload> {
    const signal = composeRequestSignal(
      options.downloadTimeoutMs ?? null,
      options.signal,
      "downloadTimeoutMs",
    );
    const owner = new ExportBodyOwner();
    try {
      // A signed object URL authorizes itself; never forward API headers.
      // Reject secondary redirects from storage rather than following them to
      // arbitrary hosts or downgrading transport off https:.
      let response = await this.fetchImpl(target.url, {
        method: "GET",
        redirect: "manual",
        ...(signal.signal === undefined ? {} : { signal: signal.signal }),
      });
      owner.response(response);
      if (
        response.type === "opaqueredirect" ||
        (response.status >= 300 && response.status < 400)
      ) {
        const status = response.status >= 300 && response.status < 400 ? response.status : 302;
        const detail =
          response.type === "opaqueredirect"
            ? "an unexpected opaque redirect"
            : `an unexpected HTTP ${String(status)} redirect`;
        throw new InvalidResponseError(
          status,
          `Refusing to follow ${detail} from the export storage URL. Request a fresh download URL.`,
          null,
        );
      }
      if (!response.ok) throw statusError(response.status);
      response = managedExportBody(response, owner, verification);
      const result: TraderExportDownload = {
        ...target,
        response,
        contentLength: parseContentLength(response.headers.get("content-length")),
        contentType: response.headers.get("content-type"),
        filename: filenameFromDisposition(response.headers.get("content-disposition")),
        integrity: verification ? {
          algorithm: "sha256", expectedSha256: verification.expectedSha256,
          expectedSizeBytes: verification.expectedSizeBytes,
        } : null,
      };
      owner.transfer();
      return result;
    } catch (error: unknown) {
      throw await owner.release(error);
    }
  }

  /**
   * Look up an operation and refuse it when the caller reached for the wrong
   * reader (#16137): `call()` on a Markdown route used to fail as a bad 200.
   */
  private resolveOperation(
    operationId: ApiOperationId,
    expected: ResponseKind,
    requireCredential = true,
  ): ApiClientOperation {
    const operation = operationsById.get(operationId);
    if (!operation) {
      throw new Error(`Unknown 0xinsider API operation: ${operationId}`);
    }
    const kind = operation.kind ?? "envelope";
    if (kind !== expected) {
      throw new Error(
        `${operationId} answers a "${kind}" body, not "${expected}": use ${READER_FOR_KIND[kind]}.`,
      );
    }
    // The sandbox answers every operation without a credential; production
    // does not, and the local check saves a round trip that can only be 401.
    if (requireCredential && operation.auth === "bearer" && !this.apiKey && !this.sandbox) {
      throw new Error(`${operationId} requires an API key (oxi_sk_*)`);
    }
    return operation;
  }

  /**
   * One request pipeline for every transport: URL and headers, the retry
   * policy, one deadline shared by every attempt, the typed error hierarchy,
   * and cancellation held live through body consumption. `consume` runs
   * inside that window, so a slow body is still covered by the deadline and
   * by the caller's `signal`.
   */
  private async request<T>(
    operation: ApiClientOperation,
    options: ApiRequestOptions,
    consume: (response: Response) => Promise<T>,
    transport: RequestTransport = {},
  ): Promise<T> {
    const operationId = operation.operationId;
    const timeoutMs =
      options.timeoutMs === undefined
        ? this.timeoutMs
        : assertTimeoutMs(options.timeoutMs, "timeoutMs");
    const maxRetries =
      options.maxRetries === undefined
        ? this.maxRetries
        : assertRetryCount(options.maxRetries, "maxRetries");
    const url = this.buildUrl(operation, options);
    const headers = this.buildHeaders(operation, options, transport.accept);
    const body =
      options.body === undefined ? undefined : JSON.stringify(options.body);
    const isSuccess =
      transport.isSuccess ??
      ((response: Response) => response.ok || response.status === 304);
    // A key the server does not read is a false promise of safety: the
    // request would be retried as though replayable while the route repeats
    // its effect (#16182). Refuse it here, before anything is sent.
    const eligibility = retryEligibility(operation);
    const keyed = headers.get("idempotency-key") !== null;
    if (keyed && eligibility !== "keyed") {
      throw new Error(
        `${operationId} does not honour Idempotency-Key; the API replays only ${IDEMPOTENT_WRITE_OPERATIONS.join(", ")}. Remove idempotencyKey: a retry of this request could repeat its side effect.`,
      );
    }
    // Replaying a write without a key could repeat it (a second webhook
    // endpoint, say), so only a read or a keyed write is retried (#14281).
    // `headers` and `body` are built once, above, so every attempt carries
    // the same key and the same bytes.
    const retryable =
      eligibility === "read" || (eligibility === "keyed" && keyed);
    // One deadline for every attempt: a retry that cannot finish before it is
    // not started, so the caller sees the real failure, not a timeout.
    const deadlineAt = timeoutMs === null ? null : Date.now() + timeoutMs;
    const retryDelayWithinBudget = (attempt: number, retryAfter: number | null) => {
      if (!retryable || attempt >= maxRetries) return null;
      const delay = retryDelayMs(attempt, retryAfter);
      if (delay === null) return null;
      if (deadlineAt !== null && Date.now() + delay >= deadlineAt) return null;
      return delay;
    };
    const requestSignal = composeRequestSignal(timeoutMs, options.signal);
    try {
      let response: Response;
      for (let attempt = 0; ; attempt += 1) {
        try {
          requestSignal.signal?.throwIfAborted();
          response = await this.fetchImpl(url, {
            method: operation.method,
            headers,
            ...(body === undefined ? {} : { body }),
            ...(requestSignal.signal === undefined ? {} : { signal: requestSignal.signal }),
            ...(transport.redirect ? { redirect: transport.redirect } : {}),
          });
        } catch (error: unknown) {
          // A timeout or caller abort is final; the handler below maps it.
          if (requestSignal.signal?.aborted || isTimeoutAbort(error)) throw error;
          const delay = retryDelayWithinBudget(attempt, null);
          if (delay === null) throw error;
          await sleepUnlessAborted(delay, requestSignal.signal);
          continue;
        }
        if (isSuccess(response)) break;
        const errorBody = await parseJson(response);
        const retryAfter = retryAfterSeconds(response);
        const delay = RETRYABLE_STATUSES.has(response.status)
          ? retryDelayWithinBudget(attempt, retryAfter)
          : null;
        if (delay === null) {
          throw errorFromResponse(response.status, errorBody, retryAfter, {
            requestId: response.headers.get("x-request-id"),
          });
        }
        await sleepUnlessAborted(delay, requestSignal.signal);
      }
      return await consume(response);
    } catch (error: unknown) {
      if (
        timeoutMs !== null &&
        requestSignal.timeout?.aborted &&
        requestSignal.signal?.aborted &&
        requestSignal.signal.reason === requestSignal.timeout.reason
      ) {
        // Composition preserves the first abort reason. Identity records which
        // source won even when both have fired before this catch runs (#19749).
        throw new RequestTimeoutError(operationId, timeoutMs);
      }
      if (requestSignal.signal?.aborted) {
        throw requestSignal.signal.reason;
      }
      throw error;
    }
  }

  /**
   * Execute a Stripe-style list operation and return its own list envelope
   * (`data`, `has_more`, `next_cursor`, and the route's extra fields such as
   * `facets` or `totals`). Use `paginate()` (in `pagination.ts`) to
   * auto-follow `next_cursor`.
   */
  list<P extends EdgeHunterAdvancedParams>(
    operationId: "getEdgeHunter",
    options: ConvenienceOptions & { query: P },
  ): Promise<EdgeHunterCollection<P>>;
  list<K extends ListOperationId>(
    operationId: K,
    ...options: OperationOptionsArgs<K, OperationRequestOptions<K>>
  ): Promise<OperationEnvelope<K>>;
  /** The untyped form; see the second `call` signature. */
  list<T = unknown, I extends ApiOperationId = ApiOperationId>(
    operationId: RuntimeListOperationId<I>,
    options?: ApiRequestOptions,
  ): Promise<ApiListEnvelope<T>>;
  async list(
    operationId: ApiOperationId,
    options: ApiRequestOptions = {},
  ): Promise<unknown> {
    if (operationId === "getEdgeHunter" && options.query?.["view"] !== "signals" &&
      options.query?.["view"] !== "observations") {
      throw new TypeError("Edge Hunter list reads require view signals or observations");
    }
    const result = await this.call<unknown>(operationId, options);
    if (isApiNotModifiedResponse(result)) {
      throw notModifiedError(
        "list() received a 304 not_modified; use call() if you send If-None-Match on a list endpoint",
        result.meta,
      );
    }
    if (!isListEnvelope<unknown>(result)) {
      throw new InvalidResponseError(
        200,
        `Operation ${operationId} did not return a list envelope: expected object "list", an array data, a boolean has_more and a string, null or absent next_cursor`,
        result,
      );
    }
    return result;
  }

  // --- Typed convenience methods (key surfaces) ---
  //
  // Each takes the route's path parameters positionally, its documented
  // query as `params` (list reads) or `options.query` (single reads), and
  // the shared transport options: `signal`, `timeoutMs`, `maxRetries`,
  // `headers` and `idempotencyKey` on a keyed write. The result is the
  // operation's own envelope, so `data` is never null; no method takes a type
  // argument any more (#16136). A 304 throws (#39039): send `If-None-Match`
  // through `call()` or a `...Conditional` method, which return the typed
  // `not_modified` result.

  getTrader(
    address: OperationPath["getTrader"]["address"],
    options: Omit<OperationRequestOptions<"getTrader">, "path"> = {},
  ): Promise<OperationEnvelope<"getTrader">> {
    return this.callEnvelope("getTrader", { ...options, path: { address } });
  }

  getTraderPnl(
    address: OperationPath["getTraderPnl"]["address"],
    options: Omit<OperationRequestOptions<"getTraderPnl">, "path"> = {},
  ): Promise<OperationEnvelope<"getTraderPnl">> {
    return this.callEnvelope("getTraderPnl", { ...options, path: { address } });
  }

  /**
   * Fetch one wallet's win record per canonical category.
   *
   * Counts every settled market at any position size, so it can differ from
   * `category_strengths` on `getTrader`, which reads the floored calibration
   * sample. A category under `min_decided_for_win_rate` keeps its `wins` and
   * `decided` with `win_rate: null` and `status: "not_enough_data"`; a category
   * the wallet has no settled market in is absent, which means no record rather
   * than a 0% record. The `Esports` record carries `games`: the wallet's record
   * per esports title (`LoL`, `CS2`, `Dota 2`, ...) under the same rule, named
   * as the holder chips name them in `category_win_rate_game`. Every record
   * carries `scopes`: its record per esports title, soccer league (`UEFA
   * Champions League`, `LaLiga`, ...) or registered league of another sport
   * (`NBA`, `ATP`, ...), each with `scope_key` and `display_name`, under the
   * same rule. Pass `params.category` to filter to one bucket; a filter that
   * reaches Esports returns its games and scopes too, and one that reaches
   * Soccer returns every league.
   */
  getTraderCategoryRecords(
    address: OperationPath["getTraderCategoryRecords"]["address"],
    params: OperationQuery["getTraderCategoryRecords"] = {},
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getTraderCategoryRecords">> {
    return this.callEnvelope("getTraderCategoryRecords", {
      ...options,
      path: { address },
      query: params,
    });
  }

  /** Read the grade proven visible at one past decision time. */
  getTraderGradeAt(
    address: OperationPath["getTraderGradeAt"]["address"],
    params: OperationQuery["getTraderGradeAt"],
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getTraderGradeAt">> {
    return this.callEnvelope("getTraderGradeAt", {
      ...options,
      path: { address },
      query: params,
    });
  }

  /**
   * List every wallet graded `min_grade` or better (S, A or B; default B) at
   * one past instant, from the same observations as
   * {@link getTraderGradeAt}. Walk the set with `paginate()`, which resends
   * `as_of`, which every page needs, and `min_grade` as given with each
   * cursor; an omitted `min_grade` takes the cursor's grade. A page
   * can hold fewer than `limit` wallets, even none, while `has_more` is true.
   * A wallet with `status: "unknown"` had a grade change in flight at
   * `as_of`. A page `status` of `"unknown"` (before `available_from`) means
   * the set is not known, never that no wallet was graded. A 503
   * `read_model_warming` means retry after `Retry-After`.
   */
  listTradersGradeAt(params: TradersGradeAtParams, options: ConvenienceOptions = {}) {
    return this.list("listTradersGradeAt", { ...options, query: params });
  }

  /**
   * Typed conditional-read variant of {@link listTradersGradeAt}. Returns the
   * list envelope on 200 or the typed `not_modified` result on 304, where
   * {@link listTradersGradeAt} throws on a 304. Send the last `ETag` as the
   * `If-None-Match` header in `options.headers`.
   */
  listTradersGradeAtConditional(params: TradersGradeAtParams, options: ConvenienceOptions = {}) {
    return this.call("listTradersGradeAt", { ...options, query: params });
  }

  /**
   * Closing line value over one wallet's large trades in a window (#32517):
   * the trades `listLargeTradeHistory` returns for the same trader, `from`,
   * `to`, `min_size` and `category`, each measured as its `clv` object is.
   * Cents per share, positive when the trade beat the market's stored close;
   * only pre-kickoff trades on a market with a measured close count.
   */
  getTraderClv(
    address: OperationPath["getTraderClv"]["address"],
    params: OperationQuery["getTraderClv"] = {},
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getTraderClv">> {
    return this.callEnvelope("getTraderClv", {
      ...options,
      path: { address },
      query: params,
    });
  }

  /**
   * Prospective follower copy test over one wallet's large buys (#37269):
   * replays Polymarket sports and esports large buys (`10,000 USD+`, `side = 0`)
   * since `coverage_from` (`2026-12-01`) against the `+60s` and `+300s` asks
   * recorded in `large_trade_follow_quotes`, net of Polymarket's taker fee.
   */
  getTraderCopyTest(
    address: OperationPath["getTraderCopyTest"]["address"],
    params: OperationQuery["getTraderCopyTest"] = {},
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getTraderCopyTest">> {
    return this.callEnvelope("getTraderCopyTest", {
      ...options,
      path: { address },
      query: params,
    });
  }

  /**
   * One wallet's sports and esports markets, the profile positions table.
   * `status` defaults to `closed`. `cost` and `realized_pnl` are exact
   * decimals; null means the stored column is null.
   */
  getTraderMarkets(
    address: OperationPath["getTraderMarkets"]["address"],
    params: OperationQuery["getTraderMarkets"] = {},
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getTraderMarkets">> {
    return this.callEnvelope("getTraderMarkets", {
      ...options,
      path: { address },
      query: params,
    });
  }

  /**
   * Resolve 1 to 25 traders in one request (`POST /api/v1/traders/batch`).
   *
   * `traders` is sent as the request body's `traders` array, the field the
   * route requires: wallet addresses, usernames, `trd_` ids or integer trader
   * ids, resolved in input order. Until #16135 this method sent the array as
   * `identifiers`, a field the route does not declare, so every call was
   * refused for a missing `traders`. `options.expand` is sent as the body's
   * `expand` array and applies to every item.
   *
   * The response `data` keeps request order and one row per input, duplicates
   * included; a row is `status: "ok"` with `data`, or `status: "error"` with
   * the item's own `error`. An identity that resolves to nothing is a per-item
   * error, never a request failure, and since #18135 the route answers the
   * `not_found` this comment already promised: a username, `trd_` id or
   * numeric trader id that names no trader is `not_found` with `error.param`
   * `"traders"`, where it used to be an `ok` row with the input echoed into
   * `address`. A wallet address the API does not track yet stays `ok` with
   * `sync_status: "unknown"`, because that address is real and may still be
   * graded. `meta` is the batch's `BatchResponseMeta`: `request_cost` and
   * `rate_limit` follow the batch item quota, not the per-request one.
   */
  batchGetTraders(
    traders: OperationBody["batchGetTraders"]["traders"],
    options: BatchGetTradersOptions = {},
  ): Promise<OperationEnvelope<"batchGetTraders">> {
    const { expand, ...request } = options;
    return this.callEnvelope("batchGetTraders", {
      ...request,
      body: expand === undefined ? { traders } : { traders, expand },
    });
  }

  /**
   * Resolve up to 25 markets' flow and top positions in one request
   * (`POST /api/v1/markets/flow/batch`); `meta` is the batch's own.
   */
  batchGetMarketFlow(
    body: OperationBody["batchGetMarketFlow"],
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"batchGetMarketFlow">> {
    return this.callEnvelope("batchGetMarketFlow", { ...options, body });
  }

  /**
   * Up to 25 markets' stored closing lines in one request
   * (`POST /api/v1/markets/close/batch`, #33025). Each `ok` item's `data` is
   * what `getMarketClose` returns for that market; `meta` is the batch's own.
   */
  batchGetMarketClose(
    body: OperationBody["batchGetMarketClose"],
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"batchGetMarketClose">> {
    return this.callEnvelope("batchGetMarketClose", { ...options, body });
  }

  listLeaderboard(params: LeaderboardListParams = {}, options: ConvenienceOptions = {}) {
    return this.list("listLeaderboard", { ...options, query: normalizeExecutionModeQuery(params) });
  }

  listTrendingWallets(params: TrendingWalletsParams = {}, options: ConvenienceOptions = {}) {
    return this.list("listTrendingWallets", { ...options, query: params });
  }

  /** List the leagues that have their own skill leaderboard (single-object envelope). */
  listLeaderboardLeagues(options: ConvenienceOptions = {}): Promise<OperationEnvelope<"listLeaderboardLeagues">> {
    return this.callEnvelope("listLeaderboardLeagues", options);
  }

  /**
   * Fetch one sport's skill leaderboard, or with `league` one league's
   * (single-object envelope). `sport` is a slug such as `soccer`; the leagues
   * come from {@link listLeaderboardLeagues}.
   */
  getSportLeaderboard(
    sport: OperationPath["getSportLeaderboard"]["sport"],
    params: SportLeaderboardParams = {},
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getSportLeaderboard">> {
    return this.callEnvelope("getSportLeaderboard", {
      ...options,
      path: { sport },
      query: normalizeExecutionModeQuery(params),
    });
  }

  /**
   * Every sports and esports category's top three edge leaders, by category
   * and then rank (one list page, not paginated): the categories index on the
   * site. Same row shape as {@link getCategoryLeaderboard}.
   */
  listCategoryLeaders(options: ConvenienceOptions = {}) {
    return this.list("listCategoryLeaders", options);
  }

  /**
   * One page of a category's edge leaderboard: wallets ranked by the 95% lower
   * bound of their edge over the price they paid in the category. `slug` is a
   * category such as `soccer` or `esports`; `params.active_within` (`all` |
   * `7d` | `30d` | `90d`), `params.min_events`, `params.limit` and
   * `params.cursor` (the previous page's opaque `next_cursor`). `total` counts
   * the listed wallets across every page.
   */
  getCategoryLeaderboard(
    slug: OperationPath["getCategoryLeaderboard"]["slug"],
    params: OperationQuery["getCategoryLeaderboard"] = {},
    options: ConvenienceOptions = {},
  ) {
    return this.list("getCategoryLeaderboard", { ...options, path: { slug }, query: params });
  }

  /**
   * Recent large trades on Polymarket sports and esports markets, newest
   * first. The envelope's `coverage` says what is stored (#38967): from
   * `coverage.applies_from` (2026-07-06) every trade is at least
   * `coverage.min_size_usd` (10,000 USD) and priced below `coverage.max_price`
   * (0.97), so a smaller trade is out of scope, not missing. `min_size`
   * defaults to 5,000 and only raises that floor on recent trades.
   */
  listLargeTrades(params: LargeTradeListParams = {}, options: ConvenienceOptions = {}) {
    return this.list("listLargeTrades", { ...options, query: params });
  }

  /**
   * Typed conditional-read variant of {@link listLargeTrades}, for polling
   * (#18507). Returns the list envelope on 200 or the typed `not_modified`
   * result on 304, where {@link listLargeTrades} throws on a 304. Pass
   * `since` (the id of the first trade of your last answer that had trades)
   * with `If-None-Match`: a poll that finds no new trade is a 304 with no body.
   */
  listLargeTradesConditional(
    params: LargeTradeListParams = {},
    options: ConvenienceOptions = {},
  ) {
    return this.call("listLargeTrades", { ...options, query: params });
  }

  /**
   * Large-trade archive replay, newest first. Capture rules changed over the
   * archive: trades filled before 2026-07-06 were kept from about 3,000 USD,
   * later ones from the floor `coverage` states (10,000 USD, priced below
   * 0.97). `min_size` defaults to 5,000, which filters only the older rows;
   * pass `10000` for one size rule across the whole range (#38967).
   */
  listLargeTradeHistory(
    params: LargeTradeHistoryParams = {},
    options: ConvenienceOptions = {},
  ) {
    return this.list("listLargeTradeHistory", { ...options, query: params });
  }

  listPositions(params: PositionsListParams = {}, options: ConvenienceOptions = {}) {
    return this.list("listPositions", { ...options, query: params });
  }

  listLargePositions(
    params: LargePositionsListParams = {},
    options: ConvenienceOptions = {},
  ) {
    return this.list("listLargePositions", { ...options, query: params });
  }

  /**
   * List ranked sharp-money flows. Canonical since #16308 ("sharp money" is
   * the pinned product term); it calls `/api/v1/markets/sharp-money-flows`.
   */
  listSharpMoneyFlows(params: SharpMoneyFlowsParams = {}, options: ConvenienceOptions = {}) {
    return this.list("listSharpMoneyFlows", { ...options, query: params });
  }

  /**
   * List covered games: both sides with their provider ids and live scores, the
   * UTC kickoff, the provider's own status, and the winner markets (the
   * moneyline, or the three legs of a game that can end in a draw: a soccer 1X2
   * game, or a Test or first-class cricket match) with their condition ids and
   * outcome token ids; `listGameMarkets` lists the rest. Ordered by kickoff, then by
   * `event_slug`, with unscheduled games last. Pass `window: "now"` for what is
   * on now (games in play, plus any game whose kickoff was at most 3 hours ago
   * or is still to come); the default, `"all"`, is the whole catalog, which can
   * start with games weeks old. The list reaches as far ahead as Polymarket
   * lists games, about two weeks: a scheduled game past the board's 7-day
   * window comes from its stored record (`freshness.source` `stored`).
   * `protocol_version: "v1"` or `"v2"` keeps the games with a winner market on
   * that Polymarket protocol and lists only those markets, each of which
   * carries `protocol_version`; `listGameMarkets` with `protocol_version`
   * lists a game's props on either protocol. `"v2"` also counts the
   * moneyline of the game's Protocol V2 copy (a `polyv2` event): the game keeps
   * its own `event_slug`, and that market names the copy in `copy_event_slug`,
   * the slug `listGameMarkets` takes for the copy's other markets, and carries
   * no `prices`, `liquidity` or `yes_quote`. An unknown `sport` or `status`
   * returns an empty page rather than an error, and the response's `coverage`
   * names what this deployment serves.
   */
  listGames(params: GamesListParams = {}, options: ConvenienceOptions = {}) {
    return this.list("listGames", { ...options, query: params });
  }

  /**
   * List live sports futures events: the open sports markets with no kickoff
   * that `listGames` never lists. Most are season and tournament winners,
   * awards and league outrights; the rest are season-long props Polymarket
   * files under a sport, such as a halftime show. One row per Polymarket
   * event, ordered by `end_date`, then `event_slug` (a `null` end date last),
   * with its `sport`, provider `category`, live `market_count`, latest
   * `end_date` and summed Polymarket `volume`.
   * `sport` matches the sport bucket or the provider category (`"NBA"`,
   * `"Basketball"`). Read one event's markets with
   * `listGameMarkets(event_slug)`. The list is a snapshot rebuilt every
   * 300 seconds; `meta.cache_age_s` is its age.
   */
  listFutures(params: FuturesListParams = {}, options: ConvenienceOptions = {}) {
    return this.list("listFutures", { ...options, query: params });
  }

  /**
   * Read one game by its `event_slug`, the identity the `live_sports_updated`
   * webhook pulse carries. A slug outside the published coverage returns 404.
   */
  getGame(
    eventSlug: OperationPath["getGame"]["event_slug"],
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getGame">> {
    return this.callEnvelope("getGame", { ...options, path: { event_slug: eventSlug } });
  }

  /**
   * List every stored market of one game's `event_slug` and of its child
   * events: spreads, totals, team totals, period lines and player props, each
   * with its `condition_id`, `sports_market_type`, typed `line` and outcome
   * token ids, its oracle `settlement`, and its `protocol_version`: `v1` (CTF)
   * or `v2` (Protocol V2, where each outcome token id is a V2 position id);
   * the `protocol_version` filter keeps one. `families` counts every market
   * type the event holds. `main_lines` names the game's main full-game
   * `spread` and `total`, the lines the 0xinsider sports board prints, with
   * `chosen_at`; its `status` reads `unavailable` when no board build in the
   * last two hours held the game. `expand: ["sharp_money"]` adds each row's per-line
   * sharp-money split, `"quotes"` each outcome's cached `quote`, and
   * `"trading_terms"` the market's fee schedule, reward settings, order delay,
   * tick and `min_order_size_shares` from its Gamma record, with `trading`:
   * the exchange, EIP-712 domain version and verifying contract an order on
   * the market signs for, and its balance `asset_type`.
   */
  listGameMarkets(
    eventSlug: OperationPath["listGameMarkets"]["event_slug"],
    params: GameMarketsListParams = {},
    options: ConvenienceOptions = {},
  ) {
    return this.list("listGameMarkets", {
      ...options,
      path: { event_slug: eventSlug },
      query: params,
    });
  }

  /**
   * List player props across the catalog's games of one league, ordered by
   * game, stat, player and line. Each row names the player (null, with
   * `player_unavailable_reason`, when the provider stored no title), the
   * provider stat and the typed line (null for a yes/no prop). Pass
   * `expand: ["quotes"]` for each outcome's cached quote, the object
   * {@link OxinsiderApiClient.listGameMarkets} returns. Follow `next_cursor`
   * while `has_more` is true: a page can hold fewer than `limit` rows, or
   * none, when a sparse `player` filter stops at its read budget.
   * `coverage.sources_unavailable` names each game catalog source that could
   * carry the league's games and did not answer; while it is non-empty the
   * page can be missing that source's games.
   */
  listProps(params: PropsListParams, options: ConvenienceOptions = {}) {
    return this.list("listProps", { ...options, query: params });
  }

  /**
   * The Polymarket fair price of one game outcome (#34557), to price a bet
   * offered elsewhere against. Name the outcome by `condition_id` and
   * `outcome`, or by `event_slug`, `market_type`, `outcome_label` and (on a
   * spread or total) `line`. `data.fair.prob` is the midpoint normalised over
   * the market's outcomes; `data.status` is `ok` only when the book is
   * two-sided, within `max_spread_c` (default 3 cents), at or above
   * `min_book_usd_within_2c` (default $500) where the depth is known, and
   * observed within 60 seconds. A missing value is null, never 0.
   */
  getFairPrice(params: FairPriceParams, options: ConvenienceOptions = {}): Promise<OperationEnvelope<"getFairPrice">> {
    return this.callEnvelope("getFairPrice", { ...options, query: params });
  }

  /**
   * What one Polymarket order on a game outcome costs in fees, before and
   * after the wallet's rebate tier (#36591). Name the outcome by
   * `condition_id` and `outcome`, and the size by `shares` or `notional_usd`.
   * `side` defaults to `buy`, `role` to `taker`, and `price` to the live
   * book. With `wallet`, `data.wallet` holds its taker and maker tiers read
   * from Polymarket and `data.rebate_usd` what they return on this order; a
   * tier Polymarket does not answer for is `unavailable` and the after-rebate
   * figures are null. A missing value is null, never 0.
   */
  getFeeQuote(params: FeeQuoteParams, options: ConvenienceOptions = {}): Promise<OperationEnvelope<"getFeeQuote">> {
    return this.callEnvelope("getFeeQuote", { ...options, query: params });
  }

  /**
   * List the game markets Polymarket settled, as recorded, oldest first: one
   * row per market per settled state, the `data` of the `market_settled`
   * webhook event. Start from `since` (RFC 3339) to catch up after downtime,
   * or pass the last page's `next_cursor` to poll for what was recorded
   * after it; the cursor keeps the filters it was issued for.
   * `sports_market_type` defaults to `moneyline` (`*` for every type), or
   * to every type when `condition_id` is set. `condition_id` (at most 20)
   * and `event_slug` (at most 10) find one market or one game; a polyv2
   * copy is listed when its own condition id or slug is named. Each row
   * carries `protocol_version`, `v1` or `v2`.
   * `next_cursor` is always present: `has_more: true` means fetch it now,
   * `has_more: false` means the walk reached `complete_through` (two minutes
   * behind now), so keep it and read again later. A page can hold fewer than
   * `limit` rows, or none, while `has_more` is true.
   */
  listSettledMarkets(params: SettledMarketsListParams, options: ConvenienceOptions = {}) {
    return this.list("listSettledMarkets", { ...options, query: params });
  }

  /**
   * Read where the graded money sits on one whole game: S, A and B grade USD per
   * outcome summed across the game's markets, each outcome's share, the leader,
   * wallet counts by grade and the backend's verdict. Every aggregate field is
   * `null` unless `status` is `computed`. A game still computing answers 503
   * `read_model_warming` with `Retry-After`, which the client's retries honour.
   * Pro and Max.
   */
  getGameSharpMoney(
    eventSlug: OperationPath["getGameSharpMoney"]["event_slug"],
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getGameSharpMoney">> {
    return this.callEnvelope("getGameSharpMoney", { ...options, path: { event_slug: eventSlug } });
  }

  /**
   * List a game's newest fills across every market in it, newest first and
   * live: the moneyline, spreads, totals and every prop. The list does not
   * page (`has_more` is always `false`); deduplicate on `id`. This method
   * throws on a 304, so poll with {@link listGameTradesConditional} and
   * `If-None-Match`; it returns the typed `not_modified` result instead.
   * `source_as_of` dates the underlying source copy (the live stream stamp, or
   * Polymarket's origin answer time from CloudFront Date/Age headers — up to
   * 300 s old on Protocol V2 games). `source_stale` is `true` only when the
   * rows are the game's last saved read served because its refresh is running
   * late (over 29 s old on a Protocol V2 game); `false` on a V2 game means a
   * read from the last 29 s, which a refresh may still be replacing. A 503
   * `read_model_warming` means the first read is still running.
   */
  listGameTrades(
    eventSlug: OperationPath["listGameTrades"]["event_slug"],
    params: GameTradesParams = {},
    options: ConvenienceOptions = {},
  ) {
    return this.list("listGameTrades", {
      ...options,
      path: { event_slug: eventSlug },
      query: params,
    });
  }

  /**
   * Typed conditional-read variant of {@link listGameTrades}, for polling.
   * Returns the list envelope on 200 or the typed `not_modified` result on
   * 304, where {@link listGameTrades} throws on a 304. Send the last `ETag`
   * as the `If-None-Match` header in `options.headers`.
   */
  listGameTradesConditional(
    eventSlug: OperationPath["listGameTrades"]["event_slug"],
    params: GameTradesParams = {},
    options: ConvenienceOptions = {},
  ) {
    return this.call("listGameTrades", {
      ...options,
      path: { event_slug: eventSlug },
      query: params,
    });
  }

  /**
   * The graded holders of up to 25 of one game's markets in one request
   * (`GET /api/v1/games/{event_slug}/holders`): each item is
   * {@link getMarketHolders} for one market with `min_grade: "B"` (S, A and B
   * rows), cut to `limit`; the `totals` count S and A wallets (#36945).
   * Batch envelope, so `meta` is the batch's own. With `params.as_of:
   * "kickoff"` (#34064) each item is that market's stored kickoff roster, or an
   * item error whose `reason` is `kickoff_roster_pending` or
   * `kickoff_roster_not_captured`.
   */
  getGameHolders(
    eventSlug: OperationPath["getGameHolders"]["event_slug"],
    params: OperationQuery["getGameHolders"],
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getGameHolders">> {
    return this.callEnvelope("getGameHolders", {
      ...options,
      path: { event_slug: eventSlug },
      query: params,
    });
  }

  searchMarkets(
    q: OperationQuery["searchMarkets"]["q"],
    options: ConvenienceOptions & { query?: Omit<OperationQuery["searchMarkets"], "q"> } = {},
  ) {
    const { query, ...request } = options;
    return this.list("searchMarkets", { ...request, query: { ...query, q } });
  }

  searchContent(
    q: OperationQuery["searchContent"]["q"],
    options: ConvenienceOptions & { query?: Omit<OperationQuery["searchContent"], "q"> } = {},
  ) {
    const { query, ...request } = options;
    return this.list("searchContent", { ...request, query: { ...query, q } });
  }

  exploreMarkets(params: ExploreMarketsParams = {}, options: ConvenienceOptions = {}) {
    return this.list("exploreMarkets", { ...options, query: params });
  }

  /** One market's flow and top positions (`GET /api/v1/market/{condition_id}/flow`). */
  getMarketFlow(
    conditionId: OperationPath["getMarketFlow"]["condition_id"],
    options: Omit<OperationRequestOptions<"getMarketFlow">, "path"> = {},
  ): Promise<OperationEnvelope<"getMarketFlow">> {
    return this.callEnvelope("getMarketFlow", {
      ...options,
      path: { condition_id: conditionId },
    });
  }

  getMarketSnapshot(
    conditionId: OperationPath["getMarketSnapshot"]["condition_id"],
    options: Omit<OperationRequestOptions<"getMarketSnapshot">, "path"> = {},
  ): Promise<OperationEnvelope<"getMarketSnapshot">> {
    return this.callEnvelope("getMarketSnapshot", {
      ...options,
      path: { condition_id: conditionId },
    });
  }

  /**
   * One page of a market's graded holder roster from a complete provider
   * holder scan: S and A wallets by default, `params.min_grade: "B"` adds B
   * (#36945; before, the default listed B).
   * `params.outcome` (`yes` | `no` | `all`), `params.min_grade` (`S` | `A` |
   * `B`), `params.limit` and `params.cursor` (the previous page's opaque `next_cursor`). The page carries
   * the `market`, `scan` and roster `totals` beside `data`; `total` is the
   * count matching the filters across every page. The `totals` count S and
   * A wallets, the graded money; their `*_grades` and `*_grade_usd` splits
   * add B.
   *
   * `params.as_of: "kickoff"` (#34064) pages a game moneyline's roster as it
   * was stored at kickoff instead, with its clocks in `as_of` and
   * `data_quality`. With none stored it throws
   * {@link KickoffRosterPendingError} (until 30 seconds after kickoff; `retryAt`
   * is that instant) or {@link KickoffRosterNotCapturedError} (terminal), never
   * today's roster. Replay a cursor with the same `as_of`.
   */
  getMarketHolders(
    conditionId: OperationPath["getMarketHolders"]["condition_id"],
    params: OperationQuery["getMarketHolders"] = {},
    options: ConvenienceOptions = {},
  ) {
    return this.list("getMarketHolders", {
      ...options,
      path: { condition_id: conditionId },
      query: params,
    });
  }

  /**
   * A market's largest holders on each outcome, every grade from S to F and
   * ungraded wallets included: the event page's Top holders table (#32238).
   * `params.limit` is holders per outcome (1-100). `data.yes` and `data.no`
   * are largest `shares` first; `data.totals` covers the whole sample, at
   * most 100 per outcome. For the complete S/A/B roster use
   * `getMarketHolders`.
   */
  getMarketTopHolders(
    conditionId: OperationPath["getMarketTopHolders"]["condition_id"],
    params: OperationQuery["getMarketTopHolders"] = {},
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getMarketTopHolders">> {
    return this.callEnvelope("getMarketTopHolders", {
      ...options,
      path: { condition_id: conditionId },
      query: params,
    });
  }

  /**
   * A market's stored closing line (#32517): each outcome's price in the
   * provider's last minute bucket that ended at or before kickoff, captured
   * once after settlement. `data.status` is `measured`, `pending` or
   * `unavailable` (with `data.unavailable_reason`); a missing close is never 0.
   */
  getMarketClose(
    conditionId: OperationPath["getMarketClose"]["condition_id"],
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getMarketClose">> {
    return this.callEnvelope("getMarketClose", {
      ...options,
      path: { condition_id: conditionId },
    });
  }

  /**
   * Closing line value of one price against a market's stored close
   * (#34558), the close `getMarketClose` reads. Pass `outcome` (0 or 1) and
   * either `price` (a Polymarket fill, 0 to 1) or `odds` with `format`.
   * `data.status` is `measured` (with `data.clv`), `in_play`, `pending` or
   * `unavailable`; a missing close is null, never 0.
   */
  getClv(params: OperationQuery["getClv"], options: ConvenienceOptions = {}): Promise<OperationEnvelope<"getClv">> {
    return this.callEnvelope("getClv", {
      ...options,
      query: params,
    });
  }

  /**
   * Fetch bucketed OHLC candles for a market's outcome tokens.
   * Resolution defaults to the server default (`"1d"`); pass `params.resolution`
   * as `"5m"` or `"1h"` for Polymarket's intraday buckets, or `"1w"`.
   * `params.from` is exclusive and `params.to` is inclusive; when both are
   * present, `from` must be less than or equal to `to`.
   */
  getMarketCandles(
    conditionId: OperationPath["getMarketCandles"]["condition_id"],
    params: OperationQuery["getMarketCandles"] = {},
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getMarketCandles">> {
    return this.callEnvelope("getMarketCandles", {
      ...options,
      path: { condition_id: conditionId },
      query: params,
    });
  }

  /**
   * Fetch one market's net buyers and net sellers over the last 24 hours
   * (the default) or 7 days: the window totals and the top 25 wallets on each
   * side, live, as the market page's wallets in/out panel shows a Pro viewer.
   * Pass `params.window` as `"24h"` or `"7d"`.
   */
  getMarketWalletsInOut(
    conditionId: OperationPath["getMarketWalletsInOut"]["condition_id"],
    params: OperationQuery["getMarketWalletsInOut"] = {},
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getMarketWalletsInOut">> {
    return this.callEnvelope("getMarketWalletsInOut", {
      ...options,
      path: { condition_id: conditionId },
      query: params,
    });
  }

  /**
   * List one market's taker fills of 100 USD or more in a time window,
   * newest first, each fill once (`id` is its transaction hash and log
   * index). Pass `params.from` (inclusive) and `params.to` (exclusive) as
   * RFC 3339 times; walk the window with `paginate()`, which resends the
   * same `from` and `to` with each cursor, as the cursor requires. `coverage`
   * says what the record holds: a window before `coverage.recorded_from`
   * reads empty because it is outside the record (not recorded, or past the
   * `coverage.retention_days` a fill is served), and a first page serves no
   * fill after `coverage.complete_through`. To follow a market, read again with
   * `from` at the last `complete_through` and deduplicate on `id`. A 503
   * `read_model_warming` means retry after `Retry-After`.
   */
  listMarketTrades(
    conditionId: OperationPath["listMarketTrades"]["condition_id"],
    params: MarketTradesParams = {},
    options: ConvenienceOptions = {},
  ) {
    return this.list("listMarketTrades", {
      ...options,
      path: { condition_id: conditionId },
      query: params,
    });
  }

  /**
   * Typed conditional-read variant of {@link listMarketTrades}. Returns the
   * list envelope on 200 or the typed `not_modified` result on 304, where
   * {@link listMarketTrades} throws on a 304. Send the last `ETag` as the
   * `If-None-Match` header in `options.headers`.
   */
  listMarketTradesConditional(
    conditionId: OperationPath["listMarketTrades"]["condition_id"],
    params: MarketTradesParams = {},
    options: ConvenienceOptions = {},
  ) {
    return this.call("listMarketTrades", {
      ...options,
      path: { condition_id: conditionId },
      query: params,
    });
  }

  /**
   * List stored price moves, newest episode first: every move of 2 cents or
   * more in a sports or esports market's outcome-0 midpoint that the
   * detector published as `market_price_moved` (pre-game moves kept 90
   * days, in-play and phase-unknown moves 14), each with
   * `outcome_after`, the midpoint 15 and 60 minutes later and at a pre-game
   * move's kickoff and whether the move held there (kept at least half of
   * it). A `null` held flag means not measured, never false. Narrow with at
   * most one of `league`, `event_slug` and `condition_id`. A page reads a
   * fixed share of the history, so it can hold fewer than `limit` moves, even
   * none, while `has_more` is true: walk with `paginate()`, which follows
   * `next_cursor` until `has_more` is false. A 503 `read_model_warming`
   * means retry after `Retry-After`.
   */
  listPriceMoves(params: PriceMovesParams = {}, options: ConvenienceOptions = {}) {
    return this.list("listPriceMoves", { ...options, query: params });
  }

  /**
   * Typed conditional-read variant of {@link listPriceMoves}. Returns the
   * list envelope on 200 or the typed `not_modified` result on 304, where
   * {@link listPriceMoves} throws on a 304. Send the last `ETag` as the
   * `If-None-Match` header in `options.headers`.
   */
  listPriceMovesConditional(params: PriceMovesParams = {}, options: ConvenienceOptions = {}) {
    return this.call("listPriceMoves", { ...options, query: params });
  }

  /**
   * List one market's stored price moves, newest episode first: the items,
   * filters and paging of {@link listPriceMoves} for one market. A market
   * with no stored move returns an empty page; a market outside sports and
   * esports answers 404 `market_out_of_scope`.
   */
  listMarketPriceMoves(
    conditionId: OperationPath["listMarketPriceMoves"]["condition_id"],
    params: MarketPriceMovesParams = {},
    options: ConvenienceOptions = {},
  ) {
    return this.list("listMarketPriceMoves", {
      ...options,
      path: { condition_id: conditionId },
      query: params,
    });
  }

  /**
   * Typed conditional-read variant of {@link listMarketPriceMoves}. Returns
   * the list envelope on 200 or the typed `not_modified` result on 304, where
   * {@link listMarketPriceMoves} throws on a 304. Send the last `ETag` as the
   * `If-None-Match` header in `options.headers`.
   */
  listMarketPriceMovesConditional(
    conditionId: OperationPath["listMarketPriceMoves"]["condition_id"],
    params: MarketPriceMovesParams = {},
    options: ConvenienceOptions = {},
  ) {
    return this.call("listMarketPriceMoves", {
      ...options,
      path: { condition_id: conditionId },
      query: params,
    });
  }

  /**
   * Fetch one suspicious trade by raw `whale_alerts.id` or the `rf_`-prefixed
   * id list responses emit. The envelope's `object` is `"suspicious_trade"`.
   */
  getSuspiciousTrade(
    id: OperationPath["getSuspiciousTrade"]["id"],
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getSuspiciousTrade">> {
    return this.callEnvelope("getSuspiciousTrade", { ...options, path: { id } });
  }

  /** List stored trades whose recorded suspicion score meets the flag threshold. */
  listSuspiciousTrades(
    params: SuspiciousTradesListParams = {},
    options: ConvenienceOptions = {},
  ) {
    return this.list("listSuspiciousTrades", { ...options, query: params });
  }

  getLargeTrade(
    id: OperationPath["getLargeTrade"]["id"],
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getLargeTrade">> {
    return this.callEnvelope("getLargeTrade", { ...options, path: { id } });
  }

  // --- Exports ---

  /**
   * Cancel a submitted export (`POST /api/v1/trader/{address}/export/cancel`, #16254).
   *
   * Resolves to the job resource after the cancel, the same shape
   * `getTraderExportStatus` returns: `cancelled` for a job no worker had
   * started, `cancel_requested` for a running one (poll the status route at
   * `poll_after_s` until it reads `cancelled`), or the job unchanged when a
   * cancel can no longer reach it (its file is being published, or it is
   * already terminal). Compare `status` rather than assuming success. A
   * cancel never deletes a ready file, never returns quota, and is safe to
   * repeat, so it is retried on a transport or 5xx failure like a read.
   */
  cancelTraderExport(
    address: OperationPath["cancelTraderExport"]["address"],
    jobId: OperationQuery["cancelTraderExport"]["job_id"],
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"cancelTraderExport">> {
    return this.callEnvelope("cancelTraderExport", {
      ...options,
      path: { address },
      query: { job_id: jobId },
    });
  }

  // --- Webhooks ---

  listWebhooks(options: ConvenienceOptions = {}) {
    return this.list("listWebhooks", options);
  }

  getWebhook(
    id: OperationPath["getWebhook"]["id"],
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getWebhook">> {
    return this.callEnvelope("getWebhook", { ...options, path: { id } });
  }

  createWebhook(
    body: OperationBody["createWebhook"],
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"createWebhook">> {
    return this.callEnvelope("createWebhook", { ...options, body });
  }

  /** Admit durable consent; 202 acknowledges admission, not activation. */
  createWebhookVerificationAttempt(
    id: OperationPath["createWebhookVerificationAttempt"]["id"],
    body: OperationBody["createWebhookVerificationAttempt"],
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"createWebhookVerificationAttempt">> {
    return this.callEnvelope("createWebhookVerificationAttempt", { ...options, path: { id }, body });
  }

  /** Poll current consent state without issuing or restarting a challenge. */
  getWebhookVerificationAttempt(
    id: OperationPath["getWebhookVerificationAttempt"]["id"],
    attemptId: OperationPath["getWebhookVerificationAttempt"]["attempt_id"],
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getWebhookVerificationAttempt">> {
    return this.callEnvelope("getWebhookVerificationAttempt", { ...options, path: { id, attempt_id: attemptId } });
  }

  updateWebhook(
    id: OperationPath["updateWebhook"]["id"],
    body: OperationBody["updateWebhook"],
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"updateWebhook">> {
    return this.callEnvelope("updateWebhook", { ...options, path: { id }, body });
  }

  deleteWebhook(
    id: OperationPath["deleteWebhook"]["id"],
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"deleteWebhook">> {
    return this.callEnvelope("deleteWebhook", { ...options, path: { id } });
  }

  /**
   * Fetch the self-describing webhook event catalog (each entry's `id`,
   * description, payload shape, and active/dormant status).
   */
  listWebhookEvents(options: ConvenienceOptions = {}) {
    return this.list("listWebhookEvents", options);
  }

  /** List delivery attempts for one webhook endpoint (Stripe-style list). */
  listWebhookDeliveries(
    webhookId: OperationPath["listWebhookDeliveries"]["id"],
    params: OperationQuery["listWebhookDeliveries"] = {},
    options: ConvenienceOptions = {},
  ) {
    return this.list("listWebhookDeliveries", {
      ...options,
      path: { id: webhookId },
      query: params,
    });
  }

  /**
   * Requeue one `dead_letter` delivery with a fresh attempt budget and return
   * the delivery row. Re-enabling a disabled endpoint resends nothing, so this
   * is how its dead-lettered deliveries are recovered. The API answers 409 when
   * the delivery is already delivered or still queued, or when the endpoint is
   * disabled, unverified, or no longer subscribed to the delivery's event type;
   * the error message names the fix. Pass `idempotencyKey` to make a retry safe.
   */
  redeliverWebhookDelivery(
    webhookId: OperationPath["redeliverWebhookDelivery"]["id"],
    deliveryId: OperationPath["redeliverWebhookDelivery"]["delivery_id"],
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"redeliverWebhookDelivery">> {
    return this.callEnvelope("redeliverWebhookDelivery", {
      ...options,
      path: { id: webhookId, delivery_id: deliveryId },
    });
  }

  // --- System ---

  getHealth(options: ConvenienceOptions = {}): Promise<OperationEnvelope<"getHealth">> {
    return this.callEnvelope("getHealth", options);
  }

  getApiDiscovery(options: ConvenienceOptions = {}): Promise<OperationEnvelope<"getApiDiscovery">> {
    return this.callEnvelope("getApiDiscovery", options);
  }

  /**
   * Which V1 reads the API serves for Polymarket (`GET /api/v1/coverage`).
   * Public: needs no API key.
   */
  getCoverage(options: ConvenienceOptions = {}): Promise<OperationEnvelope<"getCoverage">> {
    return this.callEnvelope("getCoverage", options);
  }

  getAccountIdentity(options: ConvenienceOptions = {}): Promise<OperationEnvelope<"getAccountIdentity">> {
    return this.callEnvelope("getAccountIdentity", options);
  }

  /**
   * One wallet's context as Markdown, ready to paste into a model prompt
   * (`GET /api/v1/trader/{address}/context.md`). The JSON form of the same
   * read is `getTraderContext`.
   */
  getTraderContextMarkdown(
    address: OperationPath["getTraderContextMarkdown"]["address"],
    options: Omit<
      OperationRequestOptions<"getTraderContextMarkdown">,
      "path"
    > = {},
  ): Promise<string> {
    return this.text("getTraderContextMarkdown", { ...options, path: { address } });
  }

  /**
   * One market's context as Markdown
   * (`GET /api/v1/market/{condition_id}/context.md`). The JSON form is
   * `getMarketSnapshot`.
   */
  getMarketContextMarkdown(
    conditionId: OperationPath["getMarketContextMarkdown"]["condition_id"],
    options: Omit<
      OperationRequestOptions<"getMarketContextMarkdown">,
      "path"
    > = {},
  ): Promise<string> {
    return this.text("getMarketContextMarkdown", {
      ...options,
      path: { condition_id: conditionId },
    });
  }

  /**
   * Mint a sandbox key (`POST /api/v1/agents/register`), the one write that
   * needs no credential. Answers `201`, which is why the SDK had no method
   * for it until #16137: the drift gate counted only operations with a
   * documented `200`. `meta.status` is `201`; `data.api_key` is the
   * `oxi_sk_test_*` key to pass to `OxinsiderApiClient.sandbox()`.
   *
   * Nothing is stored: the key cannot be listed or revoked and does not
   * expire. Register again for another one.
   */
  registerAgent(options: ConvenienceOptions = {}): Promise<OperationEnvelope<"registerAgent">> {
    return this.callEnvelope("registerAgent", options);
  }

  getUsage(options: ConvenienceOptions = {}): Promise<OperationEnvelope<"getUsage">> {
    return this.callEnvelope("getUsage", options);
  }

  /**
   * Fetch today's algorithmic Pick of the Day slate, a dated slate, or one
   * pick by `pick_id` (single-object envelope). Pass `{ view: "summary" }` for
   * the compact representation or `{ pick_id }` for one entitled pick; passing
   * transport options (`ConvenienceOptions`) as the first argument remains
   * supported for existing callers.
   */
  getPickOfTheDay(
    params?: PickOfTheDayParams,
    options?: ConvenienceOptions,
  ): Promise<OperationEnvelope<"getPickOfTheDay">>;
  getPickOfTheDay(
    options?: ConvenienceOptions,
  ): Promise<OperationEnvelope<"getPickOfTheDay">>;
  getPickOfTheDay(
    paramsOrOptions?: PickOfTheDayParams | ConvenienceOptions,
    options?: ConvenienceOptions,
  ): Promise<OperationEnvelope<"getPickOfTheDay">> {
    const resolved = splitConvenienceParams<PickOfTheDayParams>(paramsOrOptions, options);
    return this.callEnvelope("getPickOfTheDay", {
      ...resolved.options,
      ...(resolved.params === undefined ? {} : { query: resolved.params }),
    });
  }

  /**
   * Fetch a past product day's Pick of the Day slate (single-object envelope),
   * gated by the key's tier the same way the dated web page is. `date` is a
   * product day in America/New_York, `YYYY-MM-DD`; today's date is the same
   * read as `getPickOfTheDay`. Pass `{ view: "summary" }` or `{ pick_id }` as
   * `params`; passing `ConvenienceOptions` as the second argument remains
   * supported. A past day with no published pick throws the 404 `not_found`
   * with `error.param` `date`, which a retry cannot change; a date after today
   * throws the 400 `bad_request`.
   */
  getPickOfTheDayForDate(
    date: NonNullable<OperationQuery["getPickOfTheDay"]["date"]>,
    params?: PickOfTheDayForDateParams,
    options?: ConvenienceOptions,
  ): Promise<OperationEnvelope<"getPickOfTheDay">>;
  getPickOfTheDayForDate(
    date: NonNullable<OperationQuery["getPickOfTheDay"]["date"]>,
    options?: ConvenienceOptions,
  ): Promise<OperationEnvelope<"getPickOfTheDay">>;
  getPickOfTheDayForDate(
    date: NonNullable<OperationQuery["getPickOfTheDay"]["date"]>,
    paramsOrOptions?: PickOfTheDayForDateParams | ConvenienceOptions,
    options?: ConvenienceOptions,
  ): Promise<OperationEnvelope<"getPickOfTheDay">> {
    const resolved = splitConvenienceParams<PickOfTheDayForDateParams>(paramsOrOptions, options);
    return this.callEnvelope("getPickOfTheDay", {
      ...resolved.options,
      query: { ...resolved.params, date },
    });
  }

  /**
   * Fetch the Pick of the Day archive with hit-rate (single-object envelope).
   * Supports `view` (`"full"` | `"summary"`), `limit`, `cursor`, `outcome`
   * (`"win"` | `"loss"` | `"void"` | `"pending"`), `rarity` (`"sharp"` |
   * `"epic"` | `"legendary"` | `"mythic"`), `category`, `from`, `to`, and
   * `season`; passing `ConvenienceOptions` as the first argument remains
   * supported.
   */
  getPickOfTheDayArchive(
    params?: PickOfTheDayArchiveParams,
    options?: ConvenienceOptions,
  ): Promise<OperationEnvelope<"getPickOfTheDayArchive">>;
  getPickOfTheDayArchive(
    options?: ConvenienceOptions,
  ): Promise<OperationEnvelope<"getPickOfTheDayArchive">>;
  getPickOfTheDayArchive(
    paramsOrOptions?: PickOfTheDayArchiveParams | ConvenienceOptions,
    options?: ConvenienceOptions,
  ): Promise<OperationEnvelope<"getPickOfTheDayArchive">> {
    const resolved = splitConvenienceParams<PickOfTheDayArchiveParams>(paramsOrOptions, options);
    return this.callEnvelope("getPickOfTheDayArchive", {
      ...resolved.options,
      ...(resolved.params === undefined ? {} : { query: resolved.params }),
    });
  }

  /**
   * Fetch the Pick of the Day track-record breakdown the stats page shows
   * (single-object envelope). Supports `view` (`"full"` | `"summary"`),
   * `sections`, and `season`; passing `ConvenienceOptions` as the first
   * argument remains supported.
   *
   * @param params Optional query parameters (`params.view`, `params.sections`, and `params.season`: `"all"`, `"current"`, or a positive season number).
   * @param options Optional request transport options.
   */
  getPickOfTheDayStats(
    params?: PickOfTheDayStatsParams,
    options?: ConvenienceOptions,
  ): Promise<OperationEnvelope<"getPickOfTheDayStats">>;
  getPickOfTheDayStats(
    options?: ConvenienceOptions,
  ): Promise<OperationEnvelope<"getPickOfTheDayStats">>;
  getPickOfTheDayStats(
    paramsOrOptions?: PickOfTheDayStatsParams | ConvenienceOptions,
    options?: ConvenienceOptions,
  ): Promise<OperationEnvelope<"getPickOfTheDayStats">> {
    const resolved = splitConvenienceParams<PickOfTheDayStatsParams>(paramsOrOptions, options);
    return this.callEnvelope("getPickOfTheDayStats", {
      ...resolved.options,
      ...(resolved.params === undefined ? {} : { query: resolved.params }),
    });
  }

  /**
   * Fetch one page of the decided markets behind a pick wallet row's printed
   * count (single-object envelope): `sample: "edge"` lists the edge's sample
   * ("won 57% of 119 markets"), `"record"` the any-size record ("58 of 121
   * markets in profit"). `basis` says whether the list stands at the instant the figures
   * were counted (`at_release`) or now (`current`); `listed` is the list's own
   * count beside `printed`. Page with `next_cursor`.
   */
  getPickOfTheDayWalletMarkets(
    pickId: string,
    address: string,
    params: PickOfTheDayWalletMarketsParams,
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getPickOfTheDayWalletMarkets">> {
    return this.callEnvelope("getPickOfTheDayWalletMarkets", {
      ...options,
      path: { pick_id: pickId, address },
      query: params,
    });
  }

  /**
   * Fetch one UTC day's resolution report (single-object envelope): how often
   * the profitable wallets' side won on the day's resolved markets: sports and
   * esports only from 2026-10-21, every Polymarket market before, as
   * `market_scope` says. `scored_grades` names the wallets' grades: S and A
   * from 2026-11-24, S, A and B before. From 2026-11-30 a call needs
   * `consensus_min_share` (0.625) of the weight; under it the market is
   * `split`. From the same day `complete_sets_stripped` is true: a set of NO
   * on all three moneyline legs of a 1X2 game is taken off each leg before a
   * wallet's side is named. `view: "totals"` drops the per-market list.
   */
  getResolutionReport(
    date: OperationQuery["getResolutionReport"]["date"],
    params: Omit<OperationQuery["getResolutionReport"], "date"> = {},
    options: ConvenienceOptions = {},
  ): Promise<OperationEnvelope<"getResolutionReport">> {
    return this.callEnvelope("getResolutionReport", { ...options, query: { ...params, date } });
  }

  /**
   * Fetch the Pick of the Day commitment ledger (single-object envelope).
   *
   * Every entry is `sealed` (a live pick: the hash, no side and no price),
   * `opened` (a settled pick: the nonce and the exact hashed payload) or
   * `uncommitted` (no commitment; once settled, its unhashed side and price
   * under `payload`). Verify an opened entry by
   * appending the hex-decoded `commitment_nonce` to the `payload` bytes as
   * received and hashing with sha256; do not reserialize the payload, since it
   * is served byte for byte as it was hashed.
   */
  getPickOfTheDayLedger(
    params?: PickOfTheDayLedgerParams,
    options?: ConvenienceOptions,
  ): Promise<OperationEnvelope<"getPickOfTheDayLedger">>;
  getPickOfTheDayLedger(
    options?: ConvenienceOptions,
  ): Promise<OperationEnvelope<"getPickOfTheDayLedger">>;
  getPickOfTheDayLedger(
    paramsOrOptions?: PickOfTheDayLedgerParams | ConvenienceOptions,
    options?: ConvenienceOptions,
  ): Promise<OperationEnvelope<"getPickOfTheDayLedger">> {
    const resolved = splitConvenienceParams<PickOfTheDayLedgerParams>(paramsOrOptions, options);
    return this.callEnvelope("getPickOfTheDayLedger", {
      ...resolved.options,
      ...(resolved.params === undefined ? {} : { query: resolved.params }),
    });
  }

  /** Read a published pick's proof by stable decimal-string pick id. */
  getPickOfTheDayLedgerEntry(pickId: string, options: ConvenienceOptions = {}): Promise<OperationEnvelope<"getPickOfTheDayLedgerEntry">> {
    return this.callEnvelope("getPickOfTheDayLedgerEntry", { ...options, path: { pick_id: pickId } });
  }

  // --- Internals ---

  /** Resolve the base URL (used by the SSE stream consumer). */
  getBaseUrl(): string {
    return this.baseUrl;
  }

  /** The configured API key, if any (used by the SSE stream consumer). */
  getApiKey(): string | undefined {
    return this.apiKey;
  }

  /** Whether this client was built in sandbox mode (#16138). */
  isSandbox(): boolean {
    return this.sandbox;
  }

  /** The resolved fetch implementation (used by the SSE stream consumer). */
  getFetch(): typeof fetch {
    return this.fetchImpl;
  }

  buildUrl(operation: ApiClientOperation, options: ApiRequestOptions): string {
    if (operation.operationId === "getEdgeHunter") {
      for (const key of EDGE_HUNTER_SELECTION_ARRAYS) {
        const value = options.query?.[key];
        if (Array.isArray(value) && (value.length === 0 || value.length > 100)) {
          throw new TypeError(`Edge Hunter ${key} selection must contain 1..100 values`);
        }
      }
    }
    const url = resolveApiUrl(
      this.baseUrl,
      interpolatePath(operation.path, options.path ?? {}),
    );
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value === null || value === undefined) {
        continue;
      }
      if (Array.isArray(value)) {
        if (
          value.length === 0 &&
          (NON_EMPTY_ARRAY_QUERY_KEYS.has(key) ||
            (operation.operationId === "getPickOfTheDayStats" &&
              (key === "sections" || key === "sections[]")))
        ) {
          throw new TypeError(
            `${operation.operationId} ${key} filter must not be an empty array`,
          );
        }
        for (const item of value) {
          url.searchParams.append(key, String(item));
        }
      } else {
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  private buildHeaders(
    operation: ApiClientOperation,
    options: ApiRequestOptions,
    accept = "application/json",
  ): Headers {
    const headers = new Headers(options.headers);
    headers.set("accept", accept);
    if (options.body !== undefined && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    if (operation.auth === "bearer" && this.apiKey) {
      headers.set("authorization", `Bearer ${this.apiKey}`);
    }
    if (options.idempotencyKey !== undefined) {
      if (/\p{Cc}/u.test(options.idempotencyKey)) {
        throw new Error(
          "Idempotency-Key must not contain ASCII control characters.",
        );
      }
      headers.set("idempotency-key", options.idempotencyKey);
    }
    // Validate the effective value after the explicit option has overridden
    // custom headers. The backend trims it before checking its byte limit;
    // a blank header is treated as no durable replay key (#19748).
    const idempotencyKey = headers.get("idempotency-key");
    if (idempotencyKey !== null) {
      if (/\p{Cc}/u.test(idempotencyKey)) {
        throw new Error(
          "Idempotency-Key must not contain ASCII control characters.",
        );
      }
      const key = idempotencyKey.trim();
      if (key.length === 0 || new TextEncoder().encode(key).byteLength > 255) {
        throw new Error(
          "Idempotency-Key must be nonempty after trimming and at most 255 UTF-8 bytes. Supply a stable nonempty key or omit it to send the mutation once.",
        );
      }
    }
    if (options.strictQuery || (operation.operationId === "getEdgeHunter" &&
      (requestedEdgeHunterAxes(options.query).length > 0 ||
        requestedEdgeHunterAdmission(options.query) !== undefined))) {
      headers.set("x-query-validation", "strict");
    }
    return headers;
  }
}

/**
 * Narrow a `call()` result to the typed 304. Takes any envelope-shaped
 * value, so it works on an `OperationResult<K>` (whose `meta` is the
 * operation's own type) as well as the loose `ApiClientResponse<T>`
 * (#16136).
 */
export function isApiNotModifiedResponse<R extends { object: string }>(
  response: R,
): response is Extract<R, ApiNotModifiedResponse> {
  return response.object === "not_modified";
}

/**
 * The error a method that returns only the envelope throws on a 304. The body
 * carries `code` and `message` so `err.code` is `"not_modified"` and
 * `err.message` names the method to use; a bare string body left both unset
 * and the message generic. The 304's own `meta` rides along, as every other
 * error's does: `err.requestId` is its `X-Request-ID` and `err.meta?.etag` the
 * `ETag` it answered with.
 */
function isNotModified(response: { object: string }): response is ApiNotModifiedResponse {
  return response.object === "not_modified";
}

function notModifiedError(
  message: string,
  meta: ApiNotModifiedResponse["meta"],
): OxinsiderApiError {
  return new OxinsiderApiError(
    304,
    { object: "error", error: { code: "not_modified", message }, meta },
    { requestId: meta.request_id ?? null },
  );
}

export function interpolatePath(
  path: string,
  params: Partial<Record<string, string | number>>,
): string {
  return path.replace(/\{([^}]+)\}/g, (_, name: string) => {
    const value = params[name];
    if (value === undefined) {
      throw new Error(`Missing path parameter: ${name}`);
    }
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new Error(`Invalid path parameter ${name}: must be a finite number`);
    }
    const raw = typeof value === "string" ? value.trim() : String(value);
    if (raw === "" || raw === "." || raw === "..") {
      throw new Error(`Invalid path parameter ${name}: must be a non-empty single path segment`);
    }
    return encodeURIComponent(raw);
  });
}

async function readResponseText(response: Response): Promise<string> {
  const unusable = response.bodyUsed || response.body?.locked === true;
  try {
    return await response.text();
  } catch (error) {
    // A consumed/locked custom-fetch response or failed allocation is a local
    // contract failure, rather than evidence of a transport interruption.
    if (unusable || error instanceof RangeError) throw error;
    throw new ResponseBodyReadError(response.status, error);
  }
}

async function parseJson(response: Response): Promise<unknown> {
  const text = await readResponseText(response);
  if (text === "") {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function notModifiedResponse(response: Response): ApiNotModifiedResponse {
  const meta: ApiNotModifiedResponse["meta"] = { status: 304 };
  const etag = response.headers.get("etag");
  if (etag) {
    meta.etag = etag;
  }
  const requestId = response.headers.get("x-request-id");
  if (requestId) {
    meta.request_id = requestId;
  }
  const queryIgnored = response.headers.get("x-query-ignored");
  if (queryIgnored) {
    meta.queryIgnored = queryIgnored;
  }
  const effectiveQuery = response.headers.get("x-effective-query");
  if (effectiveQuery) {
    meta.effectiveQuery = effectiveQuery;
  }
  const queryUnmatched = response.headers.get("x-query-unmatched");
  if (queryUnmatched) {
    meta.queryUnmatched = queryUnmatched;
  }
  return { object: "not_modified", data: null, meta };
}

function isApiEnvelope<T>(body: unknown): body is ApiEnvelope<T> {
  return (
    typeof body === "object" &&
    body !== null &&
    "object" in body &&
    "data" in body
  );
}

/**
 * Whether `body` is a list envelope whose control fields the walker can act
 * on: `object: "list"`, an array `data`, a BOOLEAN `has_more`, and a
 * `next_cursor` that is a string, `null` or absent (#16246: the check used to
 * accept any `has_more` that was merely present, so a malformed value could
 * be coerced into "no more pages" or "more pages" by truthiness).
 */
export function isListEnvelope<T>(body: unknown): body is ApiListEnvelope<T> {
  if (typeof body !== "object" || body === null) return false;
  const candidate = body as {
    object?: unknown;
    data?: unknown;
    has_more?: unknown;
    next_cursor?: unknown;
    next_offset?: unknown;
  };
  return (
    candidate.object === "list" &&
    Array.isArray(candidate.data) &&
    typeof candidate.has_more === "boolean" &&
    (candidate.next_cursor === undefined ||
      candidate.next_cursor === null ||
      typeof candidate.next_cursor === "string") &&
    (candidate.next_offset === undefined ||
      candidate.next_offset === null ||
      typeof candidate.next_offset === "number")
  );
}
