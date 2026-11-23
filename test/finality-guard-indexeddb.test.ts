import assert from "node:assert/strict";
import test from "node:test";
import { indexedDbFinalityGuardStore } from "../src/wallet/finality-guard-indexeddb.ts";
import { finalityGuardProviderCases } from "./support/finality-guard-cases.mjs";

finalityGuardProviderCases(test, assert, indexedDbFinalityGuardStore);
