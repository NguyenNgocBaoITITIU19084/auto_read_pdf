from backend.app.services.zalo_booking import jpeg_variant


def test_jxl_photo_maps_to_jpeg_copy():
    url = "https://photo-stal-35.zdn.vn/gr/jxl/bd6e06f80d35a46bfd24/2aOboRFG.jxl"
    assert jpeg_variant(url) == "https://photo-stal-35.zdn.vn/gr/jpg/bd6e06f80d35a46bfd24/2aOboRFG.jxl"[:-4] + ".jpg"


def test_jxl_keeps_query_string():
    assert jpeg_variant("https://a.zdn.vn/no/jxl/x/y.JXL?v=1") == "https://a.zdn.vn/no/jpg/x/y.jpg?v=1"


def test_other_links_unchanged():
    for url in ("https://a.zdn.vn/x/y.png", "https://a.zdn.vn/x/y.pdf", ""):
        assert jpeg_variant(url) == url
