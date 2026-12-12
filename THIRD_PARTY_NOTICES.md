# Third-party notices

`src/runtime/fabric-guest.wasm` contains QuickJS-NG (MIT) and a wasm32 slice of wasi-libc (MIT / Apache-2.0 WITH LLVM-exception). The sources, the pin (`6ec2310`), and the Rust host live in [quickjs-guest](https://github.com/blyzer/quickjs-guest). Fabric ships the built module and loads it.

## QuickJS-NG

MIT License

Copyright (c) 2017-2026 Fabrice Bellard
Copyright (c) 2017-2024 Charlie Gordon
Copyright (c) 2023-2026 Ben Noordhuis
Copyright (c) 2023-2026 Saúl Ibarra Corretgé

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## wasi-libc

The wasi-libc slice inside the wasm module was previously vendored for rquickjs from wasi-sdk 24 (`wasi-sysroot-24.0.tar.gz`). The sources are in quickjs-guest. wasi-libc is MIT / Apache-2.0 WITH LLVM-exception / Apache-2.0. wasi-sdk, which builds the archived `libc.a`, is Apache-2.0 WITH LLVM-exception. Only that object archive and the headers required to compile QuickJS against it are included.

OMP Fabric's QuickJS host-bridge design and TypeScript code-mode ergonomics were informed by the MIT-licensed [`boozedog/pi-codemode`](https://github.com/boozedog/pi-codemode) project.

Its subagent transport design was informed by the MIT-licensed [`sigilmakes/spindle`](https://github.com/sigilmakes/spindle), OMP's bundled subagent example, and LocalTerm's tmux-parity session API.

The workflow vocabulary was informed by Anthropic's dynamic workflows documentation and the MIT-licensed [`Michaelliv/pi-dynamic-workflows`](https://github.com/Michaelliv/pi-dynamic-workflows). The durable coordination model was informed by the MIT-licensed [`pi-messenger-swarm`](https://github.com/monotykamary/pi-messenger-swarm). Registered-tool interception follows the registry-chokepoint approach explored by the MIT-licensed [`pi-namespace`](https://github.com/monotykamary/pi-namespace) and [`pi-lazy-extensions`](https://github.com/monotykamary/pi-lazy-extensions) projects.

OMP Fabric adapts cooperative shell rendering, core-tool preview, diff, path-list, warning, and word-emphasis logic from the MIT-licensed [`pi-code-previews`](https://github.com/mattleong/pi-code-previews) package.

## pi-code-previews

MIT License

Copyright (c) 2026

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
