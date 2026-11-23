import test from "node:test";
import assert from "node:assert/strict";
import {indexedDbPersistentPublicCoinStore} from "../src/wallet/public-coin-persistent-indexeddb.ts";
import {persistentCoinProviderCases} from "./support/public-coin-persistent-cases.mjs";

persistentCoinProviderCases(test,assert,indexedDbPersistentPublicCoinStore);
