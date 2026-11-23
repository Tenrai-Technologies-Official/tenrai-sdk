import test from "node:test";
import * as functions from "../src/wallet/public-coin-selection.ts";
import {indexedPlanningCases} from "./support/public-coin-indexed-cases.mjs";
const hash=(n:number)=>n.toString(16).padStart(96,"0");
indexedPlanningCases(test,functions,(index:number,amount:bigint)=>({address:"a",transactionId:hash(index),outputIndex:0,amount,height:1}));
