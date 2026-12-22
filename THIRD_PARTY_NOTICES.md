# Third-party notices

The HCL formatting rules in `src/hcl/formatter.ts` are adapted from
HashiCorp HCL 2.24.0, under the Mozilla Public License 2.0. The license is
included in `LICENSE-HCL`.

The set ordering and hashing rules in `src/runtime/value.ts` are adapted from
go-cty 1.18.1. The MIT license is included in `LICENSE-CTY`.

## OpenPGP.js

The published package includes the OpenPGP.js 6.3.3 Node bundle under
LGPL-3.0-or-later. Its source, build instructions, licenses, and bundled library
sources are in `third_party/openpgpjs`. The library can be replaced at
`dist/vendor/openpgpjs/openpgp.mjs` with an interface-compatible version.

## Floating-point math

The floating-point logarithm and exponential approximations in `src/runtime/float-math.ts` are adapted from Go's math package.

The logarithm coefficients originate in FreeBSD's `e_log.c`.

Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.

Developed at SunPro, a Sun Microsystems, Inc. business. Permission to use, copy, modify, and distribute this software is freely granted, provided that this notice is preserved.

Copyright 2009, 2010 The Go Authors. All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met.

1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.
3. Neither the name of Google Inc. nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES, LOSS OF USE, DATA, OR PROFITS, OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
