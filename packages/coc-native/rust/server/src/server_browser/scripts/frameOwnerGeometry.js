function frameOwnerGeometry(scroll, point, clipRect) {
    if (!this.isConnected)
        throw new Error('stale browser frame owner');
    if (scroll)
        this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const rect = this.getBoundingClientRect();
    const scaleX = rect.width / this.offsetWidth, scaleY = rect.height / this.offsetHeight;
    if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY) || scaleX <= 0 || scaleY <= 0)
        throw new Error('Browser frame has no visible bounds');
    let { left, top, right, bottom } = clipRect(this);
    let ancestors = 0;
    for (let node = this; node;) {
        if (++ancestors > 256)
            throw new Error('Browser frame ancestor limit exceeded');
        const style = getComputedStyle(node);
        if (node.hidden || node.inert || style.display === 'none' || style.visibility !== 'visible' || style.contentVisibility === 'hidden')
            throw new Error('Browser frame is hidden');
        if (style.transform !== 'none') {
            const matrix = new DOMMatrixReadOnly(style.transform);
            if (!matrix.is2D || matrix.b || matrix.c || matrix.a <= 0 || matrix.d <= 0)
                throw new Error('Browser frame transform is unsupported');
        }
        const root = node.getRootNode();
        node = node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    }
    const x = rect.x + this.clientLeft * scaleX, y = rect.y + this.clientTop * scaleY;
    const width = this.clientWidth * scaleX, height = this.clientHeight * scaleY;
    left = Math.max(left, x);
    top = Math.max(top, y);
    right = Math.min(right, x + width);
    bottom = Math.min(bottom, y + height);
    if (!(right > left && bottom > top))
        throw new Error('Browser frame has no visible bounds');
    if (point) {
        let hit = this.ownerDocument.elementFromPoint(point.x, point.y);
        let shadows = 0;
        while (hit?.shadowRoot) {
            if (++shadows > 256)
                throw new Error('Browser frame hit depth limit exceeded');
            const nested = hit.shadowRoot.elementFromPoint(point.x, point.y);
            if (!nested || nested === hit)
                break;
            hit = nested;
        }
        if (hit !== this)
            throw new Error('Browser frame target is occluded');
    }
    return { x, y, width, height, left, top, right, bottom };
}
