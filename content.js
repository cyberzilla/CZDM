(function () {
    const links = Array.from(document.querySelectorAll('a[href]'));
    const images = Array.from(document.querySelectorAll('img[src]'));
    // FIX(BUG-08): Also detect lazy-loaded media with data-src attribute
    const mediaElements = Array.from(document.querySelectorAll(
        'video[src], audio[src], source[src], video[data-src], audio[data-src], source[data-src]'
    ));

    const results = [];
    const seen = new Set();
    const validExtensions = /\.(zip|rar|7z|tar|gz|iso|exe|msi|apk|mp4|mkv|avi|webm|mp3|wav|flac|ogg|jpg|jpeg|png|gif|webp|svg|pdf|doc|docx|xls|xlsx|ppt|pptx|txt|csv|bin|dat|dmg|pkg|deb|rpm)$/i;

    function addItem(url, type) {
        if (!url) return;
        try {
            const parsed = new URL(url, document.baseURI);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
            const absUrl = parsed.href;
            if (seen.has(absUrl)) return;

            const path = parsed.pathname;
            if (type === 'link' && !validExtensions.test(path)) return;
            // FIX(P3-BUG-08): Filter images by extension to exclude tracking pixels and tiny icons
            if (type === 'image' && !(/\.(jpe?g|png|gif|webp|svg|bmp|tiff?|avif)(\?|$)/i.test(path))) return;

            seen.add(absUrl);
            results.push({url: absUrl, type: type});
        } catch (e) {
        }
    }

    links.forEach(a => addItem(a.href, 'link'));
    images.forEach(img => addItem(img.src, 'image'));
    mediaElements.forEach(m => addItem(m.src || m.dataset.src, 'media'));

    return results;
})();