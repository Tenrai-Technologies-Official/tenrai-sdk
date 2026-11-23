# WASM release artifacts

The SDK uses `tenrai_wasm.js` and `tenrai_wasm_bg.wasm` for protocol rules, wallet key derivation and signing. The generated declarations describe the low-level binding. Protocol integers passed as strings use canonical decimal notation.

Build from the matching Tenrai node checkout with `wasm32-unknown-unknown` and `wasm-pack 0.13.1` installed. The packaging script verifies the Binaryen download.

```powershell
pwsh scripts/package-wasm.ps1 -Revision '<release-revision>'
```

The script writes the bindings and `release.json` to `crates/wasm/pkg/`. Copy the bundle to `wasm/` and update the pinned binary hash in `src/wallet/runtime.ts`. The manifest records the source revision and SHA-256 hashes.

Use `scripts/package-prover.ps1` in the node checkout to build the browser prover. Keep the prover manifest and its listed files together in `prover/`, then update the asset pins in `src/wallet/prover-pins.ts`. Preserve the exact bytes of the generated artifacts.
