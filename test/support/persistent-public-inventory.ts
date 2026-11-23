import {sqlitePersistentPublicCoinStore} from "../../src/wallet/public-coin-persistent-sqlite.ts";
import {sqliteFinalityGuardStore} from "../../src/wallet/finality-guard-sqlite.ts";
import type {PersistentPublicCoinStore} from "../../src/wallet/public-coin-persistent-types.ts";
import type {FinalityGuardStore} from "../../src/wallet/finality-guard-store.ts";
import {testDiskProvider} from "./disk-providers.ts";

/** Real strict-commit provider. Each invocation owns a new physical fixture cache. */
export function testPersistentPublicCoins(scope:string):Promise<PersistentPublicCoinStore>{
  return testDiskProvider("public-coins",database=>
    sqlitePersistentPublicCoinStore(database,scope,{maxCoins:10_000_000}),store=>store.close());
}
/** The actual provider persists opaque genuine Root observations; it never supplies proof success. */
export function testFinalityGuard():Promise<FinalityGuardStore>{
  return testDiskProvider("finality",database=>sqliteFinalityGuardStore(database),store=>store.close());
}
