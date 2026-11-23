import {reopenPublicCoins} from "../src/wallet/public-coin-reopen.ts";
import test from "node:test";
import {ResumableCoinInventory} from "../src/wallet/public-coin-resume.ts";
import {resumableCoinCases} from "./support/public-coin-resume-cases.mjs";
resumableCoinCases(test,ResumableCoinInventory,reopenPublicCoins);
