/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as agentApi from "../agentApi.js";
import type * as auth from "../auth.js";
import type * as crons from "../crons.js";
import type * as featureFlags from "../featureFlags.js";
import type * as http from "../http.js";
import type * as invoiceAnalysis from "../invoiceAnalysis.js";
import type * as invoiceParsing from "../invoiceParsing.js";
import type * as invoiceParsingMutations from "../invoiceParsingMutations.js";
import type * as invoices from "../invoices.js";
import type * as legacyFieldCleanup from "../legacyFieldCleanup.js";
import type * as lib_fileType from "../lib/fileType.js";
import type * as lib_pdfParser from "../lib/pdfParser.js";
import type * as lib_transactionNeedsInvoice from "../lib/transactionNeedsInvoice.js";
import type * as manualTransactions from "../manualTransactions.js";
import type * as monthData from "../monthData.js";
import type * as monthShift from "../monthShift.js";
import type * as normalizedMonthStore from "../normalizedMonthStore.js";
import type * as refundMatching from "../refundMatching.js";
import type * as router from "../router.js";
import type * as seed from "../seed.js";
import type * as userSettings from "../userSettings.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  agentApi: typeof agentApi;
  auth: typeof auth;
  crons: typeof crons;
  featureFlags: typeof featureFlags;
  http: typeof http;
  invoiceAnalysis: typeof invoiceAnalysis;
  invoiceParsing: typeof invoiceParsing;
  invoiceParsingMutations: typeof invoiceParsingMutations;
  invoices: typeof invoices;
  legacyFieldCleanup: typeof legacyFieldCleanup;
  "lib/fileType": typeof lib_fileType;
  "lib/pdfParser": typeof lib_pdfParser;
  "lib/transactionNeedsInvoice": typeof lib_transactionNeedsInvoice;
  manualTransactions: typeof manualTransactions;
  monthData: typeof monthData;
  monthShift: typeof monthShift;
  normalizedMonthStore: typeof normalizedMonthStore;
  refundMatching: typeof refundMatching;
  router: typeof router;
  seed: typeof seed;
  userSettings: typeof userSettings;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
