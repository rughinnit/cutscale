# Third-party notices

Cutscale's source code is MIT licensed (see `LICENSE`). Model weights are not part of
this repository; they are downloaded at runtime from their upstream hosting pages and
stay under the licences below. The CorridorKey step is a free integration built on the
CorridorKey model; it is not an official Corridor Digital product.

## CorridorKey

- **CorridorKey v1 keyer and neural weights**: Copyright (c) Corridor Digital. By Niko
  Pueringer. Used under the Corridor Key Licence 1.0 (a CC BY-NC-SA 4.0 variant with
  additional terms). Full terms: https://github.com/nikopueringer/CorridorKey/blob/main/LICENSE
- **ONNX exports used by this app**: `alexandrealvaro/CorridorKey` on Hugging Face
  (https://huggingface.co/alexandrealvaro/CorridorKey), CC BY-NC-SA 4.0, converted from
  the green-screen checkpoint `nikopueringer/CorridorKey_v1.0`.
- **Summary of the additional terms** (read the full licence before redistributing):
  - You may use the tool for any lawful purpose, including processing footage or images
    for commercial projects; outputs you create are yours.
  - You may not repackage, redistribute, sublicense or sell the tool or weights in whole
    or in part as a standalone product or as part of a competing product.
  - You may not offer it as a paid API or inference service.
  - Integrating it into a commercial software package requires a separate written
    agreement with Corridor Digital (contact@corridordigital.com).
  - Attribution must include the name "CorridorKey"; forks and derivatives must stay under
    the same licence and keep the attribution.
- Cutscale does not bundle CorridorKey weights. The browser downloads the ONNX buckets
  from Hugging Face on demand and caches them locally. The CorridorKey step in Cutscale
  is provided for free use in line with those terms; no paid access is offered.

## Other model weights

| Model | Licence | Upstream |
| --- | --- | --- |
| BiRefNet-Lite (MIT) | MIT | ZhengPeng7/BiRefNet; ONNX conversions by onnx-community and wonfy |
| ORMBG | Apache-2.0 | schirrmacher/ormbg; ONNX conversion by onnx-community |
| IS-Net / DIS | Apache-2.0 upstream; the onnx-community model card declares AGPL-3.0 | xuebinqin/DIS |
| Real-ESRGAN | BSD-3-Clause | xinntao/Real-ESRGAN; ONNX conversions by thisismert |
| MI-GAN | MIT | Picsart AI Research; ONNX conversion by anyisalin |
| Depth Anything V2 Small | Apache-2.0 | depth-anything/Depth-Anything-V2; ONNX conversion by onnx-community |
| DDColor Tiny | Apache-2.0 | piddnad/DDColor; ONNX conversion by irhamtri |
| SCRFD 2.5G | Apache-2.0 | InsightFace; ONNX conversion by RuteNL |
| GFPGAN v1.4 | Apache-2.0 (third-party components excepted) | TencentARC/GFPGAN; ONNX conversion by Meeperomi |

## Libraries

Preact (MIT), ONNX Runtime Web (MIT), fflate (MIT), @jsquash/avif (Apache-2.0, derived from
Squoosh and libavif), Vite (MIT), TypeScript (Apache-2.0), Vitest (MIT), Playwright
(Apache-2.0). Full licence texts ship with each package in `node_modules`.
