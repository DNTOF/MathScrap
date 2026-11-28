// Parse a PE executable's import table and delay-load import table with no
// dependency beyond Node itself, and list every DLL it binds by name. Windows
// packaging uses this to prove the statically-linked ONNX Runtime did not grow
// a runtime DLL dependency: the "no onnxruntime.dll to miss" guarantee in
// docs/dev-notes/NATIVE-OCR-ROUND1.md is structural only as long as the binary says so.
//
// Usage: node scripts/check-exe-imports.mjs [path-to-exe]
//   default exe: src-tauri/target/release/mathscrap.exe
//
// Assertions:
//   1. no import (normal or delay-load) is named onnxruntime*.dll;
//   2. the DirectML provider's graphics stack (DirectML.dll, d3d12.dll,
//      dxgi.dll, dxcore.dll) must be delay-load ONLY. Inference is CPU-only —
//      no execution provider is registered (crates/comer-native) — so nothing
//      ever calls into them, and a delay-load import costs nothing at process
//      start. A NORMAL import of any of these is a regression: build.rs's
//      /DELAYLOAD flags (R4) stopped the loader from resolving them before
//      main(), and machines without them must not die at startup again;
//   3. every other import is a Windows system DLL from the whitelist below.
//      Anything outside the whitelist fails the check with the reason, so new
//      third-party DLL dependencies cannot slip into the package silently.
//
// References: PE/COFF spec §6.5 (import directory) and §6.7 (delay-load
// import directory, IMAGE_DELAYLOAD_DESCRIPTOR with dlattrRva = 0x1).

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

const DEFAULT_EXE = path.join('src-tauri', 'target', 'release', 'mathscrap.exe')

// Windows system DLLs the packaged binary is allowed to bind. Everything here
// is in-box on Windows 10/11 (api-ms-win-* / ext-ms-* API sets covered by the
// prefix rules below). The list is the sum of what the Rust standard library,
// tauri/wry/tao, windows-sys and the static ONNX Runtime need on Windows.
//  - combase.dll: WinRT activation, in-box Windows 8+;
//  - comctl32.dll / dwmapi.dll / shcore.dll / uxtheme.dll: shell/windowing;
//  - d3d12.dll / dxcore.dll / dxgi.dll: DirectML provider's graphics stack,
//    in-box Windows 10 (dxcore since 2004) — but they must never be a
//    startup-time dependency, so MUST_BE_DELAY_LOAD above governs them and
//    the whitelist entries here are only reached if that rule is ever lifted;
//  - msvcp140.dll / msvcp140_1.dll / vcruntime140.dll / vcruntime140_1.dll:
//    VC++ 2015-2022 runtime pulled in by the static ONNX Runtime (C++).
//    In-box on Windows 11; delivered by the redistributable on Windows 10.
const SYSTEM_DLLS = new Set([
  'advapi32.dll',
  'bcrypt.dll',
  'bcryptprimitives.dll',
  'cfgmgr32.dll',
  'combase.dll',
  'comctl32.dll',
  'comdlg32.dll',
  'crypt32.dll',
  'd3d12.dll',
  'dbghelp.dll',
  'dcomp.dll',
  'dwmapi.dll',
  'dwrite.dll',
  'dxcore.dll',
  'dxgi.dll',
  'gdi32.dll',
  'imm32.dll',
  'iphlpapi.dll',
  'kernel32.dll',
  'msvcp140.dll',
  'msvcp140_1.dll',
  'msvcrt.dll',
  'ncrypt.dll',
  'netapi32.dll',
  'normaliz.dll',
  'ntdll.dll',
  'ole32.dll',
  'oleaut32.dll',
  'powrprof.dll',
  'propsys.dll',
  'psapi.dll',
  'sechost.dll',
  'secur32.dll',
  'setupapi.dll',
  'shcore.dll',
  'shell32.dll',
  'shlwapi.dll',
  'user32.dll',
  'userenv.dll',
  'uxtheme.dll',
  'vcruntime140.dll',
  'vcruntime140_1.dll',
  'version.dll',
  'win32u.dll',
  'windowscodecs.dll',
  'wininet.dll',
  'winmm.dll',
  'winspool.drv',
  'wintrust.dll',
  'ws2_32.dll',
  'wtsapi32.dll',
])

// API set / virtual DLL prefixes: virtual stubs resolved by the loader against
// real system DLLs, never files to ship.
const SYSTEM_PREFIXES = ['api-ms-win-', 'ext-ms-win-']

// The DirectML execution provider's graphics stack: never a normal import.
// Delay-load only (or absent entirely, should ort stop linking the provider).
const MUST_BE_DELAY_LOAD = new Set(['directml.dll', 'd3d12.dll', 'dxgi.dll', 'dxcore.dll'])

function fail(message) {
  console.error(`check-exe-imports: ${message}`)
  process.exit(1)
}

function main() {
  const exe = path.resolve(process.argv[2] ?? DEFAULT_EXE)
  if (!existsSync(exe)) {
    fail(`${exe} does not exist. Build it first: npm run pack:windows (or cargo build --release --features native-ocr in src-tauri).`)
  }
  const buf = readFileSync(exe)
  console.log(`check-exe-imports: ${exe} (${buf.length.toLocaleString('en-US')} bytes)`)

  // --- PE headers -----------------------------------------------------------
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) fail('not an MZ executable')
  const eLfanew = buf.readUInt32LE(0x3c)
  if (eLfanew + 24 > buf.length || buf.readUInt32LE(eLfanew) !== 0x00004550) fail('PE signature not found')
  const coff = eLfanew + 4
  const numberOfSections = buf.readUInt16LE(coff + 2)
  const sizeOfOptionalHeader = buf.readUInt16LE(coff + 16)
  const opt = coff + 20
  const magic = buf.readUInt16LE(opt)
  if (magic !== 0x10b && magic !== 0x20b) fail(`unsupported optional header magic 0x${magic.toString(16)}`)
  const is64 = magic === 0x20b
  const dataDirOffset = opt + (is64 ? 112 : 96)
  const numberOfRvaAndSizes = buf.readUInt32LE(dataDirOffset - 4)
  const dir = (index) => {
    if (index >= numberOfRvaAndSizes) return { rva: 0, size: 0 }
    return { rva: buf.readUInt32LE(dataDirOffset + index * 8), size: buf.readUInt32LE(dataDirOffset + index * 8 + 4) }
  }

  // --- sections, for RVA -> file offset ------------------------------------
  const sections = []
  const sectionsOffset = opt + sizeOfOptionalHeader
  for (let i = 0; i < numberOfSections; i += 1) {
    const s = sectionsOffset + i * 40
    sections.push({
      name: buf.toString('latin1', s, s + 8).replace(/\0.*$/, ''),
      virtualAddress: buf.readUInt32LE(s + 12),
      virtualSize: Math.max(buf.readUInt32LE(s + 8), buf.readUInt32LE(s + 16)),
      rawOffset: buf.readUInt32LE(s + 20),
    })
  }
  const rvaToOffset = (rva) => {
    if (rva === 0) return null
    for (const section of sections) {
      if (rva >= section.virtualAddress && rva < section.virtualAddress + section.virtualSize) {
        return section.rawOffset + (rva - section.virtualAddress)
      }
    }
    if (rva < sectionsOffset) return rva // PE headers are mapped at the base
    return null
  }

  const cstring = (offset, what) => {
    if (offset === null || offset >= buf.length) fail(`unreadable ${what} (offset out of range)`)
    const end = buf.indexOf(0, offset, 'latin1')
    if (end < 0) fail(`unterminated ${what}`)
    return buf.toString('latin1', offset, end)
  }

  // One thunk entry: ordinal or hint/name. Shared by INT, IAT and the
  // delay-load import name table.
  const readThunks = (thunkRva, what) => {
    const names = []
    let offset = rvaToOffset(thunkRva)
    if (offset === null) return names
    const ordinalFlag = is64 ? 0x8000000000000000n : 0x80000000n
    for (;;) {
      if (offset + (is64 ? 8 : 4) > buf.length) fail(`thunk table for ${what} runs past the file`)
      const value = is64 ? buf.readBigUInt64LE(offset) : BigInt(buf.readUInt32LE(offset))
      if (value === 0n) break
      if (value & ordinalFlag) names.push(`#${(value & 0xffffn).toString()}`)
      else names.push(cstring(rvaToOffset(Number(value & 0xffffffffn)) + 2, `${what} import name`))
      offset += is64 ? 8 : 4
      if (names.length > 100_000) fail(`thunk table for ${what} does not terminate`)
    }
    return names
  }

  // --- normal imports (directory 1) ----------------------------------------
  const imports = []
  const importDir = dir(1)
  if (importDir.rva) {
    let offset = rvaToOffset(importDir.rva)
    for (;;) {
      if (offset + 20 > buf.length) fail('import descriptor table runs past the file')
      const originalFirstThunk = buf.readUInt32LE(offset)
      const nameRva = buf.readUInt32LE(offset + 12)
      const firstThunk = buf.readUInt32LE(offset + 16)
      if (!originalFirstThunk && !nameRva && !firstThunk) break
      imports.push({
        dll: cstring(rvaToOffset(nameRva), 'import dll name'),
        functions: readThunks(originalFirstThunk || firstThunk, 'import'),
      })
      offset += 20
    }
  }

  // --- delay-load imports (directory 13) -----------------------------------
  const delays = []
  const delayDir = dir(13)
  if (delayDir.rva) {
    let offset = rvaToOffset(delayDir.rva)
    for (;;) {
      if (offset + 32 > buf.length) fail('delay-load descriptor table runs past the file')
      const fields = Array.from({ length: 8 }, (_, i) => buf.readUInt32LE(offset + i * 4))
      if (fields.every((f) => f === 0)) break
      const [grAttrs, dllNameRva, , , importNameTableRva] = fields
      if (!(grAttrs & 0x1)) fail('delay-load descriptor uses absolute VAs (dlattrRva clear); not supported')
      delays.push({
        dll: cstring(rvaToOffset(dllNameRva), 'delay-load dll name'),
        functions: readThunks(importNameTableRva, 'delay-load'),
      })
      offset += 32
    }
  }

  // --- report ---------------------------------------------------------------
  const entries = [
    ...imports.map((e) => ({ ...e, kind: 'import' })),
    ...delays.map((e) => ({ ...e, kind: 'delay-load' })),
  ].sort((a, b) => a.dll.localeCompare(b.dll) || a.kind.localeCompare(b.kind))
  if (!entries.length) fail('no imports found — not a runnable PE?')
  for (const entry of entries) {
    console.log(`  ${entry.kind.padEnd(10)} ${entry.dll}  (${entry.functions.length} function${entry.functions.length === 1 ? '' : 's'})`)
    if (entry.dll.toLowerCase() === 'directml.dll' || entry.kind === 'delay-load') {
      for (const fn of entry.functions) console.log(`               ${fn}`)
    }
  }

  // --- assertions -----------------------------------------------------------
  const problems = []
  const delaySeen = new Set()
  for (const entry of entries) {
    const dll = entry.dll.toLowerCase()
    if (/^onnxruntime/.test(dll)) {
      problems.push(`onnx runtime must be statically linked: found ${entry.kind} of ${entry.dll}`)
      continue
    }
    if (MUST_BE_DELAY_LOAD.has(dll)) {
      delaySeen.add(dll)
      if (entry.kind === 'import') {
        problems.push(`${entry.dll} is a NORMAL import: the loader would resolve it at process start and machines without it die before main() — build.rs's /DELAYLOAD flags must cover it`)
      } else {
        console.log(`ok  ${entry.dll} is delay-load only (${entry.functions.length} thunk(s) [${entry.functions.join(', ')}]) — never loaded on the CPU inference path`)
      }
      continue
    }
    if (SYSTEM_DLLS.has(dll)) continue
    if (SYSTEM_PREFIXES.some((prefix) => dll.startsWith(prefix))) continue
    problems.push(`non-system DLL ${entry.dll} (${entry.kind}) is not in the whitelist — if it is really in-box on Windows, add it to SYSTEM_DLLS with a justification; if it is third-party, it must ship or go`)
  }
  for (const dll of MUST_BE_DELAY_LOAD) {
    if (!delaySeen.has(dll)) console.log(`note: ${dll} is not imported at all (ort no longer links the DirectML provider?) — acceptable`)
  }

  if (problems.length) {
    for (const problem of problems) console.error(`FAIL ${problem}`)
    process.exit(1)
  }
  console.log(`check-exe-imports ok: ${imports.length} import(s), ${delays.length} delay-load DLL(s), no onnxruntime*.dll, graphics stack delay-load, whitelist clean`)
}

main()
