"""Import old photos and documents from Zalo PC's own data folder into the permanent archive
(docs/superpowers/specs/2026-11-26-zalo-pc-import-design.md). Read-only on Zalo PC's folder."""
import io
import logging

logger = logging.getLogger("backend.zalo_pc_import")

JPEG_QUALITY = 92


def jxl_decoder_ok() -> bool:
    try:
        import pillow_jxl  # noqa: F401  registers the JPEG XL format with Pillow
        return True
    except Exception as e:  # missing wheel / native library
        logger.warning(f"JPEG XL decoder unavailable: {e}")
        return False


def jxl_to_jpeg(data: bytes) -> bytes:
    """A JPEG XL photo as JPEG (quality 92, EXIF kept). ValueError when it cannot be decoded."""
    from PIL import Image

    import pillow_jxl  # noqa: F401

    try:
        with Image.open(io.BytesIO(data)) as im:
            exif = im.info.get("exif")
            rgb = im.convert("RGB")
            out = io.BytesIO()
            kwargs = {"quality": JPEG_QUALITY}
            if exif:
                kwargs["exif"] = exif
            rgb.save(out, "JPEG", **kwargs)
            return out.getvalue()
    except Exception as e:
        raise ValueError(f"Không đọc được ảnh JPEG XL: {e}") from e
