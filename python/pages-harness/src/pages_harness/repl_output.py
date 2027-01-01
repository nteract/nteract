"""Render an execution record for an agent while retaining its original outputs for Pages."""

from __future__ import annotations

import base64
import struct
import zlib
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from itertools import chain, islice
from typing import Any

DEFAULT_REPL_CHARS = 8192
DEFAULT_MAX_REPL_IMAGES = 4
DEFAULT_MAX_REPL_IMAGE_BYTES = 5 * 1024 * 1024
# Compressed attachment bytes and decompressed PNG scanlines have different budgets.
_MAX_PNG_SCANLINE_BYTES = 64 * 1024 * 1024
_PNG_BLOCK_BYTES = 64 * 1024
_IMAGE_MIMES: tuple[str, ...] = ("image/png", "image/jpeg", "image/webp")
_TABLE_ROWS = 8
_TABLE_COLUMNS = 12


def _trim(text: str, limit: int) -> str:
    """Keep both ends of a stream or repr, accounting for the omission marker."""
    if len(text) <= limit:
        return text
    marker = "\n… {count} characters omitted …\n"
    room = limit - len(marker.format(count=len(text)))
    if room < 2:
        return text[: max(0, limit - 1)] + "…"[:limit]
    head = room // 2
    return text[:head] + marker.format(count=len(text) - room) + text[-(room - head) :]


def _value(value: Any, depth: int = 2) -> str:
    """Small Python-style values for table cells and JSON without an accompanying repr."""
    if isinstance(value, str):
        return repr(value[:64]) + ("…" if len(value) > 64 else "")
    if isinstance(value, (list, tuple, dict)):
        if not depth:
            return f"<{type(value).__name__} of length {len(value)}>"
        if isinstance(value, dict):
            parts = [f"{_value(k, 0)}: {_value(v, depth - 1)}" for k, v in islice(value.items(), 8)]
            left, right = "{", "}"
        else:
            parts = [_value(v, depth - 1) for v in value[:8]]
            left, right = "[", "]"
        if len(value) > len(parts):
            parts.append("…")
        return left + ", ".join(parts) + right
    return repr(value)


def _cell(value: Any) -> str:
    text = _value(value, 1)
    return text[:63] + "…" if len(text) > 64 else text


def _remaining_budget(value: Any, room: int, depth: int = 0) -> int:
    """Charge a lower bound before repr so large strings and nested cells stay bounded."""
    if isinstance(value, str):
        return room - len(value) - 2
    if isinstance(value, (list, tuple, dict)):
        if depth >= 32 or len(value) > room:
            return -1
        room -= 2
        items = chain.from_iterable(value.items()) if isinstance(value, dict) else value
        for item in items:
            room = _remaining_budget(item, room, depth + 1)
            if room < 0:
                break
        return room
    if isinstance(value, int):
        return room - max(1, value.bit_length() // 4)
    return room - 1


def _complete_table(rows: list[dict[Any, Any]], limit: int) -> str | None:
    """Try all returned cells first. Give up as soon as the budget is exhausted."""
    width = len(rows[0])
    title = f"Rows returned: {len(rows)} · columns: {width}"
    remaining = limit - len(title)
    # Each cell needs at least a separator and one character, including the header.
    if 2 * width * (len(rows) + 1) > remaining:
        return None
    keys = list(rows[0])
    lines = [title]
    # Render the first row's keys as the header, then its values and every subsequent row.
    for index, row in enumerate(chain([rows[0]], rows)):
        if not isinstance(row, dict) or len(row) != width:
            return None
        cells = []
        for key in keys:
            if key not in row:
                return None
            value = key if index == 0 else row[key]
            if _remaining_budget(value, remaining - 1) < 0:
                return None
            cell = repr(value)
            remaining -= len(cell) + 1
            if remaining < 0:
                return None
            cells.append(cell)
        lines.append("\t".join(cells))
    return "\n".join(lines)


@dataclass
class _Table:
    row_count: int
    column_count: int
    keys: list[Any]
    lines: list[str]
    complete: str | None
    reuse_number: int | None = None

    def render(self, limit: int) -> str:
        if self.complete is not None and len(self.complete) <= limit:
            return self.complete
        # Never splice the end of one row onto the beginning of another.
        title = f"Rows returned: {self.row_count} · columns in first row: {self.column_count}"
        hint = (
            f"Use rows = Out[{self.reuse_number}] to reuse {self.row_count} returned "
            f"{'row' if self.row_count == 1 else 'rows'}. Fetch limits still apply."
            if self.reuse_number is not None
            else ""
        )
        header = "\t".join(_cell(k) for k in self.keys)
        for n in range(len(self.lines), 0, -1):
            lines = [f"{title} · preview: {n} × {len(self.keys)}", header, *self.lines[:n]]
            if hint:
                lines.append(hint)
            elif n < self.row_count or len(self.keys) < self.column_count:
                lines.append("Filter rows, select columns or aggregate for more detail.")
            text = "\n".join(lines)
            if len(text) <= limit:
                return text
        if hint and len(hint) <= limit:
            return title + "\n" + hint if len(title) + 1 + len(hint) <= limit else hint
        return (title + "\nSelect fewer columns for a preview.")[:limit]


def _table(rows: Any, limit: int) -> _Table | None:
    if not isinstance(rows, list) or not rows or not isinstance(rows[0], dict) or not rows[0]:
        return None
    sample = rows[:_TABLE_ROWS]
    keys = list(islice(rows[0], _TABLE_COLUMNS))
    width = len(rows[0])
    if any(
        not isinstance(row, dict) or len(row) != width or not all(k in row for k in keys)
        for row in sample
    ):
        return None
    # Counts refer to the returned value. SQL may already have applied a fetch limit.
    lines = ["\t".join(_cell(row[k]) for k in keys) for row in sample]
    return _Table(len(rows), width, keys, lines, _complete_table(rows, limit))


def _result(data: Mapping[str, Any], limit: int) -> str | _Table:
    # A MIME bundle describes alternative representations of the same value.
    llm = data.get("text/llm+plain", {}).get("inline")
    if isinstance(llm, str):
        return llm
    payload = data.get("application/json", {})
    table = _table(payload.get("inline"), limit)
    if table is not None:
        return table
    for mime in ("text/markdown", "text/plain"):
        text = data.get(mime, {}).get("inline")
        if isinstance(text, str):
            return text
    if "inline" in payload:
        return _value(payload["inline"])
    return "[display payload omitted]"


_JPEG_SOF_MARKERS = frozenset(
    {
        0xC0,
        0xC1,
        0xC2,
        0xC3,
        0xC5,
        0xC6,
        0xC7,
        0xC9,
        0xCA,
        0xCB,
        0xCD,
        0xCE,
        0xCF,
    }
)


def _is_valid_png(raw: bytes) -> bool:
    if len(raw) < 33 or not raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return False
    offset = 8
    seen_ihdr = False
    seen_iend = False
    inflater = zlib.decompressobj()
    remaining = _MAX_PNG_SCANLINE_BYTES
    while offset + 12 <= len(raw):
        chunk_len = struct.unpack(">I", raw[offset : offset + 4])[0]
        chunk_type = raw[offset + 4 : offset + 8]
        payload_start = offset + 8
        payload_end = payload_start + chunk_len
        crc_end = payload_end + 4
        if crc_end > len(raw):
            return False
        payload = raw[payload_start:payload_end]
        expected_crc = struct.unpack(">I", raw[payload_end:crc_end])[0]
        if (zlib.crc32(chunk_type + payload) & 0xFFFFFFFF) != expected_crc:
            return False
        if not seen_ihdr:
            if chunk_type != b"IHDR" or chunk_len != 13:
                return False
            width, height = struct.unpack(">II", payload[:8])
            if width <= 0 or height <= 0:
                return False
            seen_ihdr = True
        elif chunk_type == b"IDAT":
            # One zlib stream can span many IDAT chunks. Bound input slices too,
            # since unconsumed_tail copies the input that has not been read yet.
            for start in range(0, len(payload), _PNG_BLOCK_BYTES):
                pending = payload[start : start + _PNG_BLOCK_BYTES]
                while pending:
                    try:
                        # A zero max_length means unlimited. Probe one byte past
                        # the limit so the exact boundary still permits a trailer.
                        block = inflater.decompress(pending, min(_PNG_BLOCK_BYTES, remaining + 1))
                    except zlib.error:
                        return False
                    remaining -= len(block)
                    if remaining < 0 or inflater.unused_data:
                        return False
                    pending = inflater.unconsumed_tail
        elif chunk_type == b"IEND":
            if chunk_len != 0:
                return False
            seen_iend = True
            break
        offset = crc_end
    return seen_ihdr and seen_iend and inflater.eof and remaining < _MAX_PNG_SCANLINE_BYTES


def _is_valid_jpeg(raw: bytes) -> bool:
    n = len(raw)
    if n < 4 or not raw.startswith(b"\xff\xd8"):
        return False
    pos = 2
    seen_sof = False
    seen_sos = False
    while pos < n:
        while pos < n and raw[pos] != 0xFF:
            pos += 1
        while pos < n and raw[pos] == 0xFF:
            pos += 1
        if pos >= n:
            return False
        marker = raw[pos]
        pos += 1
        if marker == 0xD9:  # EOI
            return seen_sof and seen_sos
        if marker in (0x01, 0xD8) or 0xD0 <= marker <= 0xD7:
            continue
        if pos + 2 > n:
            return False
        seg_len = struct.unpack(">H", raw[pos : pos + 2])[0]
        if seg_len < 2 or pos + seg_len > n:
            return False
        if marker in _JPEG_SOF_MARKERS:
            if seg_len < 7:
                return False
            height, width = struct.unpack(">HH", raw[pos + 3 : pos + 7])
            if width <= 0 or height <= 0:
                return False
            seen_sof = True
        pos += seg_len
        if marker == 0xDA:  # SOS: scan entropy-coded data to next non-stuffed/non-RST marker
            seen_sos = True
            while pos < n:
                ff = raw.find(0xFF, pos)
                if ff == -1 or ff + 1 >= n:
                    return False
                nxt = raw[ff + 1]
                if nxt == 0x00 or 0xD0 <= nxt <= 0xD7:
                    pos = ff + 2
                    continue
                pos = ff
                break
    return False


def _is_valid_webp(raw: bytes) -> bool:
    if len(raw) < 16 or raw[:4] != b"RIFF" or raw[8:12] != b"WEBP":
        return False
    riff_size = struct.unpack("<I", raw[4:8])[0]
    riff_end = 8 + riff_size
    if riff_size < 4 or riff_end > len(raw):
        return False
    offset = 12
    has_dims = False
    while offset + 8 <= riff_end:
        tag = raw[offset : offset + 4]
        size = struct.unpack("<I", raw[offset + 4 : offset + 8])[0]
        p = offset + 8
        chunk_end = p + size
        if chunk_end > riff_end:
            return False
        if tag == b"VP8X":
            if size < 10:
                return False
            w = 1 + (raw[p + 4] | (raw[p + 5] << 8) | (raw[p + 6] << 16))
            h = 1 + (raw[p + 7] | (raw[p + 8] << 8) | (raw[p + 9] << 16))
            if w > 0 and h > 0:
                has_dims = True
        elif tag == b"VP8 ":
            if size < 10 or (raw[p] & 1) != 0 or raw[p + 3 : p + 6] != b"\x9d\x01\x2a":
                return False
            w = struct.unpack("<H", raw[p + 6 : p + 8])[0] & 0x3FFF
            h = struct.unpack("<H", raw[p + 8 : p + 10])[0] & 0x3FFF
            if w > 0 and h > 0:
                has_dims = True
        elif tag == b"VP8L":
            if size < 5 or raw[p] != 0x2F:
                return False
            bits = struct.unpack("<I", raw[p + 1 : p + 5])[0]
            w = (bits & 0x3FFF) + 1
            h = ((bits >> 14) & 0x3FFF) + 1
            if w > 0 and h > 0:
                has_dims = True
        offset = chunk_end + (size & 1)
    return has_dims and offset == riff_end + (riff_size & 1) or (has_dims and offset == riff_end)


def _validate_raster_bytes(raw: bytes) -> str | None:
    """Return the verified raster MIME type only if `raw` passes structural decode checks."""
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png" if _is_valid_png(raw) else None
    if raw.startswith(b"\xff\xd8"):
        return "image/jpeg" if _is_valid_jpeg(raw) else None
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp" if _is_valid_webp(raw) else None
    return None


def _decode_validated_image(
    raw_b64: str, *, max_bytes: int | None = None
) -> tuple[str, str, int] | None:
    """Validate base64 raster image bytes and return `(verified_mime, clean_b64, byte_len)` or
    `None`.
    """
    text = raw_b64.strip()
    if text.startswith("data:") and ";base64," in text[:64]:
        text = text.split(";base64,", 1)[1]
    clean = "".join(text.split())
    if not clean:
        return None
    if max_bytes is not None and ((len(clean) * 3) // 4 - 2) > max_bytes:
        return None
    try:
        decoded = base64.b64decode(clean, validate=True)
    except ValueError:
        return None
    if max_bytes is not None and len(decoded) > max_bytes:
        return None
    mime = _validate_raster_bytes(decoded)
    if mime is None:
        return None
    return mime, clean, len(decoded)


def _visible_outputs(record: Mapping[str, Any]) -> list[tuple[int, Mapping[str, Any]]]:
    """Replay display events for this tool turn, keeping original indices for attachment tags."""
    visible: list[tuple[int, Mapping[str, Any]]] = []
    positions: dict[str, list[int]] = {}
    pending_clear = False
    for idx, out in enumerate(record.get("outputs") or []):
        if not isinstance(out, Mapping):
            continue
        kind = out.get("output_type")
        if kind == "clear_output" and out.get("wait"):
            pending_clear = True
            continue
        if pending_clear or kind == "clear_output":
            visible.clear()
            positions.clear()
            pending_clear = False
            if kind == "clear_output":
                continue
        transient = out.get("transient")
        display_id = transient.get("display_id") if isinstance(transient, Mapping) else None
        if kind == "update_display_data":
            # A display from an earlier cell has no slot in this turn. Show its new value once.
            out = {**out, "output_type": "display_data"}
            if isinstance(display_id, str) and display_id in positions:
                for pos in positions[display_id]:
                    visible[pos] = (idx, out)
                continue
        if (
            isinstance(display_id, str)
            and display_id
            and kind in ("display_data", "execute_result", "update_display_data")
        ):
            positions.setdefault(display_id, []).append(len(visible))
        visible.append((idx, out))
    return visible


def _extract_repl_images_indexed(
    record: Mapping[str, Any],
    *,
    max_images: int = DEFAULT_MAX_REPL_IMAGES,
    max_total_bytes: int = DEFAULT_MAX_REPL_IMAGE_BYTES,
) -> tuple[list[dict[str, Any]], set[tuple[int, str]]]:
    if max_images <= 0 or max_total_bytes <= 0:
        return [], set()
    images: list[dict[str, Any]] = []
    attached: set[tuple[int, str]] = set()
    total_bytes = 0
    for idx, out in _visible_outputs(record):
        if out.get("output_type") not in ("display_data", "execute_result"):
            continue
        data = out.get("data")
        if not isinstance(data, Mapping):
            continue
        for mime in _IMAGE_MIMES:
            entry = data.get(mime)
            if not isinstance(entry, Mapping):
                continue
            raw_b64 = entry.get("inline")
            if not isinstance(raw_b64, str):
                continue
            validated = _decode_validated_image(raw_b64, max_bytes=max_total_bytes - total_bytes)
            if validated is None:
                continue
            true_mime, clean, size = validated
            images.append(
                {
                    "type": "image_url",
                    "image_url": {"url": f"data:{true_mime};base64,{clean}"},
                }
            )
            attached.add((idx, mime))
            total_bytes += size
            break
        if len(images) >= max_images:
            break
    return images, attached


def extract_repl_images(
    record: Mapping[str, Any],
    *,
    max_images: int = DEFAULT_MAX_REPL_IMAGES,
    max_total_bytes: int = DEFAULT_MAX_REPL_IMAGE_BYTES,
) -> list[dict[str, Any]]:
    """Extract validated raster images from a REPL record as OpenAI `image_url` blocks.

    Reads `display_data` and `execute_result` outputs without mutating `record`.
    Validates base64 and magic bytes (skipping corrupt/non-image payloads and relabeling
    mismatched MIME types) while enforcing `max_images` and `max_total_bytes`.
    """
    images, _ = _extract_repl_images_indexed(
        record,
        max_images=max_images,
        max_total_bytes=max_total_bytes,
    )
    return images


def _strip_inline_images_for_json(
    outputs: Sequence[Mapping[str, Any]],
    attached_keys: set[tuple[int, str]],
) -> list[dict[str, Any]]:
    """Return a shallow copy of `outputs` replacing inline raster base64 with accurate placeholders.

    Entries in `attached_keys` become `[image attached]`; remaining raster entries become
    `[image omitted]` so oversized or capped images never leak raw base64 into tool JSON.
    Leaves the original execution record intact for history, replay, and Page publishing.
    """
    cleaned: list[dict[str, Any]] = []
    for idx, out in enumerate(outputs):
        if not isinstance(out, Mapping):
            continue
        if out.get("output_type") in (
            "display_data",
            "update_display_data",
            "execute_result",
        ) and isinstance(out.get("data"), Mapping):
            data = out["data"]
            if any(
                isinstance(data.get(m), Mapping) and isinstance(data[m].get("inline"), str)
                for m in _IMAGE_MIMES
            ):
                new_data = dict(data)
                for mime in _IMAGE_MIMES:
                    entry = new_data.get(mime)
                    if isinstance(entry, Mapping) and isinstance(entry.get("inline"), str):
                        new_entry = dict(entry)
                        new_entry["inline"] = (
                            "[image attached]"
                            if (idx, mime) in attached_keys
                            else "[image omitted]"
                        )
                        new_data[mime] = new_entry
                new_out = dict(out)
                new_out["data"] = new_data
                cleaned.append(new_out)
                continue
        cleaned.append(dict(out))
    return cleaned


def format_repl_output(record: Mapping[str, Any], *, max_chars: int = DEFAULT_REPL_CHARS) -> str:
    """Preview a REPL execute() record as text. Only the preview is budgeted in characters."""
    if max_chars <= 0:
        return ""
    sections: list[tuple[str, str | _Table]] = []
    png_images = 0
    other_images = 0
    for _, out in _visible_outputs(record):
        kind = out.get("output_type")
        if kind == "stream":
            text_obj = out.get("text")
            inline = text_obj.get("inline") if isinstance(text_obj, Mapping) else None
            sections.append(
                (
                    str(out.get("name") or "stdout"),
                    inline if isinstance(inline, str) else "[stream payload omitted]",
                )
            )
        elif kind == "error":
            sections.append((str(out.get("ename") or "Error"), str(out.get("evalue") or "")))
        elif kind in ("display_data", "execute_result"):
            data = out.get("data")
            if not isinstance(data, Mapping):
                continue
            image_mimes = [m for m in data if m in _IMAGE_MIMES]
            non_text_non_image = [m for m in data if m not in _IMAGE_MIMES and m != "text/plain"]
            plain_entry = data.get("text/plain")
            plain_inline = (
                plain_entry.get("inline")
                if isinstance(plain_entry, Mapping) and isinstance(plain_entry.get("inline"), str)
                else ""
            )
            is_default_img_repr = "text/plain" not in data or plain_inline.startswith(
                ("b'", 'b"', "<Figure ", "<IPython.core.display.Image")
            )
            if image_mimes and not non_text_non_image and is_default_img_repr:
                if image_mimes == ["image/png"]:
                    png_images += 1
                else:
                    other_images += len(image_mimes)
                continue
            label = f"Out[{out['execution_count']}]" if "execution_count" in out else "Output"
            value = _result(data, max_chars)
            count = out.get("execution_count")
            if (
                kind == "execute_result"
                and isinstance(value, _Table)
                and record.get("output_reuse") is True
                and type(count) is int
                and count > 0
                and count == record.get("execution_count")
            ):
                value.reuse_number = count
            sections.append((label, value))
    total_images = png_images + other_images
    if total_images:
        if other_images == 0:
            sections.insert(0, ("Display", f"PNG images in execution record: {png_images}"))
        else:
            sections.insert(0, ("Display", f"Images in execution record: {total_images}"))
    if not sections:
        return ("Execution failed" if record.get("status") == "error" else "Done (no output)")[
            :max_chars
        ]

    # Share the budget across streams and the final value or error. Short sections
    # release space to long ones, so a noisy print can't hide the exception.
    parts = [""] * len(sections)
    room = max_chars - 2 * (len(parts) - 1)

    def size(index: int) -> int:
        label, text = sections[index]
        return len(label) + 2 + len(text.render(max_chars) if isinstance(text, _Table) else text)

    for i, index in enumerate(sorted(range(len(parts)), key=size)):
        label, text = sections[index]
        budget = max(0, room // (len(parts) - i))
        prefix = f"{label}:\n"[:budget]
        available = budget - len(prefix)
        parts[index] = prefix + (
            text.render(available) if isinstance(text, _Table) else _trim(text, available)
        )
        room -= len(parts[index])
    return "\n\n".join(part.rstrip("\n") for part in parts)[:max_chars]
