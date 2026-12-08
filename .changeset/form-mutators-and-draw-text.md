---
"effect-pdf": minor
---

Add AcroForm field mutators and high-level `Draw.drawText`:

- `Form.setRequired`: toggle the `FF_REQUIRED` flag on an AcroForm field's `/Ff` entry.
- `Form.setWidgetRect`: update a widget annotation's `/Rect` in place and refresh (or clear for signature fields) its `/AP` appearance stream.
- `Form.getFieldEntry` / `Form.setFieldEntry`: read, write, or delete custom entries on an AcroForm field dictionary without clobbering other entries.
- `Dropdown` multi-select parity: expose `multiSelect` and `selectedValues` on `Dropdown` (preserving `selected` for backwards compatibility), accept `multiSelect` and array `selected` in `CreateDropdownOptions`, and accept `string | ReadonlyArray<string>` in `selectDropdown` and `fillFields`.
- `Draw.drawText`: high-level dual pipeable text drawing with `withState` isolation, fill color, fill opacity (`ExtGState`), degree rotation, `maxWidth` wrapping with configurable `lineHeight`, standard/embedded font hex encoding, and automatic `/Resources /Font` registration in `Draw.applyToPage`.
- `Form` text appearance generation: width-aware font auto-fit when `fontSize` is `0`, multiline word-wrapping to widget width, and transparent widget backgrounds/borders unless `/MK` specifies `/BG` or `/BC`.
