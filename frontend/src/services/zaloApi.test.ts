import { describe, expect, it } from 'vitest';
import { apiClient } from './api';
import { getZaloMediaUrl, messageHasImage, onArchivedImageError, zaloMessageMediaUrl } from './zaloApi';

const base = () => apiClient.defaults.baseURL || '';
const msg = (over = {}) => ({ id: 7, media_url: 'https://f.zdn.vn/a.jpg', archive_status: 'saved' as const, ...over });

describe('zaloMessageMediaUrl', () => {
  it('serves the archived copy once saved', () => {
    expect(zaloMessageMediaUrl(msg())).toBe(`${base()}/zalo/messages/7/file`);
  });
  it('uses the Zalo link otherwise', () => {
    for (const st of ['pending', 'failed', 'expired', 'skipped', null, undefined] as const) {
      expect(zaloMessageMediaUrl(msg({ archive_status: st }))).toBe(getZaloMediaUrl('https://f.zdn.vn/a.jpg'));
    }
    const jxl = 'https://f.zdn.vn/a.jxl';
    expect(zaloMessageMediaUrl(msg({ archive_status: 'pending', media_url: jxl }))).toBe(getZaloMediaUrl(jxl));
  });
});

describe('onArchivedImageError', () => {
  it('falls back to the Zalo link once, then hides the image', () => {
    const m = msg();
    const img = document.createElement('img');
    img.setAttribute('src', zaloMessageMediaUrl(m));
    onArchivedImageError(img, m);
    expect(img.getAttribute('src')).toBe('https://f.zdn.vn/a.jpg');
    expect(img.style.display).not.toBe('none');
    onArchivedImageError(img, m);
    expect(img.style.display).toBe('none');
  });
  it('hides at once when there is no archived copy, using the requested style', () => {
    const img = document.createElement('img');
    img.setAttribute('src', 'https://f.zdn.vn/a.jpg');
    onArchivedImageError(img, msg({ archive_status: 'pending' }), 'opacity');
    expect(img.style.opacity).toBe('0');
  });
});

describe('messageHasImage', () => {
  it('counts a Zalo link or an archived copy, nothing else', () => {
    expect(messageHasImage({ msg_type: 'image', media_url: 'https://f.zdn.vn/a.jpg', archive_status: null })).toBe(true);
    // a Zalo PC import placeholder: no link, but the photo is in the archive
    expect(messageHasImage({ msg_type: 'image', media_url: '', archive_status: 'saved' })).toBe(true);
    expect(messageHasImage({ msg_type: 'image', media_url: '', archive_status: 'pending' })).toBe(false);
    expect(messageHasImage({ msg_type: 'file', media_url: '', archive_status: 'saved' })).toBe(false);
  });
  it('serves an archived placeholder from the archive file route', () => {
    expect(zaloMessageMediaUrl({ id: 9, media_url: '', archive_status: 'saved' })).toBe(`${base()}/zalo/messages/9/file`);
  });
});
