import {after} from "node:test";
import {DatabaseSync} from "./sqlite.ts";
import {mkdtemp,rm,lstat,realpath} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";

const owned=new Set<{directory:string;close:()=>Promise<void>}>();
/** Dedicated physical files for component fixtures; never an application or user database. */
export async function testDiskProvider<T>(
  label:string,
  open:(database:DatabaseSync)=>T|Promise<T>,
  close:(provider:T)=>void|Promise<void>,
):Promise<T>{
  if(!/^[a-z-]{1,40}$/.test(label))throw new TypeError("Invalid fixture database label.");
  const directory=await mkdtemp(join(process.env["TENRAI_TEST_CWD"]??tmpdir(),"tenrai-sdk-"+label+"-"));
  const database=new DatabaseSync(join(directory,"fixture.sqlite"));
  let provider:T;
  try{provider=await open(database);}
  catch(error){
    try{database.close();}catch{}
    await removeOwned(directory);
    throw error;
  }
  owned.add({directory,close:async()=>{await close(provider);}});
  return provider;
}
async function removeOwned(directory:string):Promise<void>{
  const details=await lstat(directory);
  if(!details.isDirectory()||details.isSymbolicLink()||resolve(await realpath(directory))!==resolve(directory))
    throw new Error("The owned fixture directory changed; refusing cleanup.");
  await rm(directory,{recursive:true,force:false});
}
after(async()=>{
  const failures:unknown[]=[];
  for(const entry of owned){
    try{await entry.close();await removeOwned(entry.directory);}
    catch(error){failures.push(error);}
  }
  owned.clear();
  if(failures.length)throw new AggregateError(failures,"Fixture database cleanup failed.");
});
