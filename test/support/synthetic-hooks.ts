// Resolve hook of the *.synthetic.ts tests: the wallet's public input evidence comes from synthetic-evidence.ts.
const double = new URL("./synthetic-evidence.ts", import.meta.url).href;

interface Resolved { url: string; shortCircuit?: boolean }
type Next = (specifier: string, context: { parentURL?: string }) => Promise<Resolved>;

export async function resolve(specifier: string, context: { parentURL?: string }, next: Next): Promise<Resolved> {
  const resolved = await next(specifier, context);
  if (resolved.url.endsWith("/src/wallet/public-send-evidence.ts") && context.parentURL !== double) {
    return { ...resolved, url: double, shortCircuit: true };
  }
  return resolved;
}
