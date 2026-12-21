"""HLS playlist parsing and AES-128 segment handling.

The upstream streams are single-rendition media playlists:
  #EXT-X-KEY:METHOD=AES-128,URI="https://<cdn>/crypt.key?auth_key=…",IV=0x…
  #EXTINF:6.005,
  https://<cdn>/.../seg0.ts?auth_key=…
Every URI is absolute; segment + key tokens are re-minted per playlist fetch,
so a fresh playlist refreshes all downstream tokens at once.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Optional
from urllib.parse import urljoin

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.padding import PKCS7


@dataclass
class HlsKey:
    uri: str
    iv: Optional[bytes] = None  # None -> derive from media sequence number


@dataclass
class HlsSegment:
    url: str
    duration: float
    media_sequence: int
    key: Optional[HlsKey]  # None when the playlist is unencrypted


@dataclass
class HlsPlaylist:
    url: str
    media_sequence: int
    target_duration: int
    endlist: bool  # True -> VOD; False -> live EVENT/sliding window
    segments: list[HlsSegment] = field(default_factory=list)

    @property
    def duration_seconds(self) -> float:
        return sum(s.duration for s in self.segments)

    @property
    def is_vod(self) -> bool:
        return self.endlist

    def summary(self) -> str:
        enc = "AES-128" if self.segments and self.segments[0].key else "clear"
        kind = "VOD" if self.is_vod else "LIVE-EVENT"
        return (
            f"{kind} | {len(self.segments)} segments | "
            f"{self.duration_seconds / 60:.1f} min | {enc}"
        )


def parse_playlist(text: str, playlist_url: str) -> HlsPlaylist:
    """Parse a media playlist into keys + segments (absolute URLs)."""
    media_sequence = 0
    target_duration = 0
    endlist = False
    current_key: Optional[HlsKey] = None
    segments: list[HlsSegment] = []
    pending_duration: Optional[float] = None

    def _abs(uri: str) -> str:
        return urljoin(playlist_url, uri)

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("#EXT-X-MEDIA-SEQUENCE:"):
            media_sequence = int(line.split(":", 1)[1])
        elif line.startswith("#EXT-X-TARGETDURATION:"):
            target_duration = int(line.split(":", 1)[1])
        elif line.startswith("#EXT-X-ENDLIST"):
            endlist = True
        elif line.startswith("#EXT-X-KEY:"):
            attrs = dict(_parse_attrs(line[len("#EXT-X-KEY:"):]))
            method = attrs.get("METHOD", "NONE")
            if method == "NONE":
                current_key = None
            else:
                iv = None
                if "IV" in attrs:
                    iv = _parse_iv(attrs["IV"])
                current_key = HlsKey(uri=_abs(attrs.get("URI", "")), iv=iv)
        elif line.startswith("#EXTINF:"):
            try:
                pending_duration = float(line[len("#EXTINF:"):].split(",")[0])
            except ValueError:
                pending_duration = None
        elif not line.startswith("#"):
            if pending_duration is None:
                continue
            segments.append(
                HlsSegment(
                    url=_abs(line),
                    duration=pending_duration,
                    media_sequence=media_sequence + len(segments),
                    key=current_key,
                )
            )
            pending_duration = None

    return HlsPlaylist(
        url=playlist_url,
        media_sequence=media_sequence,
        target_duration=target_duration,
        endlist=endlist,
        segments=segments,
    )


def _parse_attrs(attr_text: str) -> list[tuple[str, str]]:
    """Parse HLS attribute lists: KEY=VALUE,KEY=VALUE,"quoted, value"."""
    attrs: list[tuple[str, str]] = []
    for m in re.finditer(r'([A-Z0-9-]+)=("[^"]*"|[^,]*)', attr_text):
        value = m.group(2)
        if value.startswith('"') and value.endswith('"'):
            value = value[1:-1]
        attrs.append((m.group(1), value))
    return attrs


def _parse_iv(iv_text: str) -> bytes:
    hex_part = iv_text.lower()
    if hex_part.startswith("0x"):
        hex_part = hex_part[2:]
    return bytes.fromhex(hex_part.zfill(32))


def sequence_iv(media_sequence: int) -> bytes:
    """Per HLS spec: when a KEY carries no IV, use the media sequence number
    as a 128-bit big-endian value."""
    return media_sequence.to_bytes(16, byteorder="big")


def decrypt_segment(data: bytes, key: bytes, iv: bytes) -> bytes:
    """AES-128-CBC decrypt one HLS segment and strip PKCS7 padding.

    Each HLS segment is independently PKCS7-padded, so unpadding per segment
    is correct (and lets us stream-write chunks without cross-segment state).
    """
    cipher = Cipher(algorithms.AES(key), modes.CBC(iv))
    decryptor = cipher.decryptor()
    padded = decryptor.update(data) + decryptor.finalize()
    unpadder = PKCS7(128).unpadder()
    return unpadder.update(padded) + unpadder.finalize()
