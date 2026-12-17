/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as audit from "../audit.js";
import type * as auth from "../auth.js";
import type * as camps from "../camps.js";
import type * as emails from "../emails.js";
import type * as enrollments from "../enrollments.js";
import type * as groups from "../groups.js";
import type * as http from "../http.js";
import type * as images from "../images.js";
import type * as instructors from "../instructors.js";
import type * as levels from "../levels.js";
import type * as lib from "../lib.js";
import type * as outbox from "../outbox.js";
import type * as payments from "../payments.js";
import type * as pools from "../pools.js";
import type * as prices from "../prices.js";
import type * as proba from "../proba.js";
import type * as publish from "../publish.js";
import type * as regulations from "../regulations.js";
import type * as schedule from "../schedule.js";
import type * as security from "../security.js";
import type * as securityMails from "../securityMails.js";
import type * as securityNode from "../securityNode.js";
import type * as seed from "../seed.js";
import type * as settings from "../settings.js";
import type * as staff from "../staff.js";
import type * as users from "../users.js";
import type * as waitlist from "../waitlist.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  audit: typeof audit;
  auth: typeof auth;
  camps: typeof camps;
  emails: typeof emails;
  enrollments: typeof enrollments;
  groups: typeof groups;
  http: typeof http;
  images: typeof images;
  instructors: typeof instructors;
  levels: typeof levels;
  lib: typeof lib;
  outbox: typeof outbox;
  payments: typeof payments;
  pools: typeof pools;
  prices: typeof prices;
  proba: typeof proba;
  publish: typeof publish;
  regulations: typeof regulations;
  schedule: typeof schedule;
  security: typeof security;
  securityMails: typeof securityMails;
  securityNode: typeof securityNode;
  seed: typeof seed;
  settings: typeof settings;
  staff: typeof staff;
  users: typeof users;
  waitlist: typeof waitlist;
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
