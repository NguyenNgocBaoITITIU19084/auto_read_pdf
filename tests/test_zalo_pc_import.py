import io

import pytest
from PIL import Image

from backend.app.services import zalo_pc_import as zpi


def make_jxl(color=(200, 50, 50), size=(40, 30)) -> bytes:
    import pillow_jxl  # noqa: F401  registers the JXL format

    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="JXL")
    return buf.getvalue()


def test_jxl_decoder_available():
    assert zpi.jxl_decoder_ok() is True


def test_jxl_to_jpeg_converts():
    out = zpi.jxl_to_jpeg(make_jxl())
    assert out[:3] == b"\xff\xd8\xff"
    assert Image.open(io.BytesIO(out)).size == (40, 30)


def test_jxl_to_jpeg_rejects_garbage():
    with pytest.raises(ValueError):
        zpi.jxl_to_jpeg(b"\xff\x0anot really jxl")
