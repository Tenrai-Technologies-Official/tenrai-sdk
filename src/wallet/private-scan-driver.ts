import type {FinalityProof} from "./finality-guard.ts";
import type { TenraiClient } from "../client.ts";
import { TenraiApiError,TenraiWalletError } from "../errors.ts";
import type { CallOptions } from "../http.ts";
import type { PrivateLocalScanStore } from "./private-local-store.ts";
import type { PrivateInventoryStore } from "./private-inventory-store.ts";
import { collectInventory,readInventory,writeInventory,type InventoryScan } from "./private-inventory-runtime.ts";

export const FINALITY_BYTES = 6 * 1024 * 1024 + 64 * 1024;

export type PrivateScanRequest=
  |{kind:"anchor"}|{kind:"bridge";after:string;max_links?:number}|{kind:"cut_proof";height:number}
  |{kind:"notes";from:number}|{kind:"spend_proof";from_height:number;at_height:number;root:string}
  |{kind:"spend_keys";at_height:number;after:string|null}
  |{kind:"local_read";generation:string;page:string}|{kind:"local_write";generation:string;page:string}
  |{kind:"inventory_read";id:string}|{kind:"inventory_write";id:string}
  |{kind:"checkpoint"}|{kind:"done"};
export interface PrivateRefreshScan extends InventoryScan {
  takeAnchor(answer:string):void;takeBridge(answer:string):void;takeCutProof(answer:string):void;
  takeNotes(answer:string):void;notesRefused():void;
  takeSpendProof(answer:string):void;spendProofRefused():void;
  takeSpendKeys(answer:string):void;spendKeysRefused():void;
  takeLocalRead(bytes:Uint8Array):void;localWriteBytes():Uint8Array;localWritten():void;
  checkpointWritten():void;scratchGeneration():string|undefined;
}
export interface PrivateScanDriver {
  proof:FinalityProof;
  scan:PrivateRefreshScan;client:TenraiClient;localPages:PrivateLocalScanStore|undefined;
  inventoryPages:PrivateInventoryStore|undefined;assertOpen():void;
  readRecords(call:CallOptions):Promise<void>;save():Promise<Uint8Array>;
}
function live(context:PrivateScanDriver,call:CallOptions):void{context.assertOpen();call.signal?.throwIfAborted();}
function notHeld(error:unknown):boolean{return error instanceof TenraiApiError&&error.status===404;}
/** The links the scan asks for in one bridge answer, one when it names none, at most 64. */
export function bridgeLinks(asked:unknown):number{
  if(asked===undefined)return 1;
  if(typeof asked!=="number"||!Number.isInteger(asked)||asked<1||asked>64)throw new TenraiWalletError("The private scan asked for an invalid bridge length.","invalid");
  return asked;
}
export async function answerPrivateScan(
  context:PrivateScanDriver,request:Exclude<PrivateScanRequest,{kind:"done"}>,call:CallOptions,
):Promise<void>{
  const {scan,client}=context;const api=client.privateTransfers;live(context,call);
  switch(request.kind){
    case"checkpoint":{
      const sealed=await context.save();live(context,call);
      await context.localPages?.clearExcept(scan.scratchGeneration()??null);live(context,call);
      await collectInventory(scan,context.inventoryPages,sealed,context.assertOpen,call);
      scan.checkpointWritten();return;
    }
    case"inventory_read":return readInventory(scan,context.inventoryPages,request.id,context.assertOpen,call);
    case"inventory_write":return writeInventory(scan,context.inventoryPages,request.id,context.assertOpen,call);
    case"local_read":{
      if(!context.localPages)throw new TenraiWalletError("Provide a durable encrypted private recovery store.","rejected");
      const bytes=await context.localPages.read(request.generation,request.page);live(context,call);
      if(bytes===null)throw new TenraiWalletError("An encrypted private recovery page is missing; rescan authenticated history.","invalid");
      scan.takeLocalRead(bytes);return;
    }
    case"local_write":{
      if(!context.localPages)throw new TenraiWalletError("Provide a durable encrypted private recovery store.","rejected");
      await context.localPages.write(request.generation,request.page,scan.localWriteBytes());live(context,call);
      scan.localWritten();return;
    }
    case"anchor":{const answer=await api.anchor(call);live(context,call);await context.proof(()=>scan.takeAnchor(JSON.stringify(answer)));return;}
    case"bridge":{
      const answer=await api.finalityBridge(request.after,{...call,maxLinks:bridgeLinks(request.max_links),maxResponseBytes:FINALITY_BYTES});
      live(context,call);await context.proof(()=>scan.takeBridge(JSON.stringify(answer)));
      // Each certified bridge advances a bounded durable frontier even before note recovery starts.
      await context.save();return;
    }
    case"cut_proof":{const answer=await api.finalizedCutProof(request.height,{...call,maxResponseBytes:FINALITY_BYTES});live(context,call);await context.proof(()=>scan.takeCutProof(JSON.stringify(answer)));return;}
    case"notes":{
      let page;
      try{page=await api.notes({...call,from:request.from,limit:512});}
      catch(error){
        if(!notHeld(error))throw error;
        await context.readRecords(call);live(context,call);scan.notesRefused();return;
      }
      live(context,call);scan.takeNotes(JSON.stringify(page));return;
    }
    case"spend_proof":{
      let page;
      try{page=await api.nullifierUpdate({...call,fromHeight:request.from_height,atHeight:request.at_height,root:request.root});}
      catch(error){if(!notHeld(error))throw error;live(context,call);scan.spendProofRefused();return;}
      live(context,call);scan.takeSpendProof(JSON.stringify(page));return;
    }
    case"spend_keys":{
      let page;
      try{page=await api.nullifierKeys({...call,atHeight:request.at_height,
        ...(request.after===null?{}:{after:request.after}),limit:512});}
      catch(error){if(!notHeld(error))throw error;live(context,call);scan.spendKeysRefused();return;}
      live(context,call);scan.takeSpendKeys(JSON.stringify(page));return;
    }
  }
}
