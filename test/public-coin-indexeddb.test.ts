import assert from "node:assert/strict";
import test from "node:test";
import { webcrypto } from "node:crypto";
import { indexedDbPublicCoinStore } from "../src/wallet/public-coin-indexeddb.ts";
import { PublicCoinOperations } from "../src/wallet/public-coin-store.ts";
import { publicCoinProviderCases } from "./support/public-coin-cases.mjs";

globalThis.crypto ??= webcrypto as unknown as Crypto;

publicCoinProviderCases(test, assert, indexedDbPublicCoinStore, PublicCoinOperations);
