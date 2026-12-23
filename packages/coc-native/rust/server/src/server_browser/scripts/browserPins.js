function browserPins(command) {
    const scope = window;
    let layer = scope.__cocPagePins;
    if (!command.pins.length) {
        const clicked = layer?.clicked ?? [];
        layer?.dispose();
        return { gone: [], clicked };
    }
    const squash = (value) => (value ?? '').replace(/\s+/g, '').toLowerCase();
    const find = (target) => {
        if (!('tag' in target))
            return undefined;
        let root = document;
        for (const host of target.shadowHosts) {
            let open;
            try {
                open = host ? root.querySelector(host)?.shadowRoot : null;
            }
            catch {
                open = null;
            }
            if (!open)
                return undefined;
            root = open;
        }
        let selected;
        try {
            const matches = target.selector ? root.querySelectorAll(target.selector) : [];
            if (matches.length === 1 && matches[0].localName === target.tag)
                selected = matches[0];
        }
        catch { }
        const text = squash(target.text);
        const sameText = (element) => {
            const current = squash(element.textContent);
            return target.text.length >= 500 ? current.startsWith(text) : current === text;
        };
        if (!text || (selected && sameText(selected)))
            return selected;
        const same = Array.from(root.querySelectorAll(target.tag)).slice(0, 2000).filter(sameText);
        return same.length === 1 ? same[0] : selected;
    };
    if (!layer) {
        const host = document.createElement('coc-page-pins');
        const styles = {
            all: 'initial', position: 'fixed', left: '0', top: '0', width: '0', height: '0', overflow: 'visible',
            display: 'block', 'z-index': '2147483646', 'pointer-events': 'none', contain: 'layout style',
        };
        for (const [name, value] of Object.entries(styles))
            host.style.setProperty(name, value, 'important');
        const root = host.attachShadow({ mode: 'closed' });
        const drawn = new Map();
        let frame = 0;
        const place = () => {
            for (const { pin, button, element } of drawn.values()) {
                let rect;
                if (!('tag' in pin.target))
                    rect = { ...pin.target, x: pin.target.x - window.scrollX, y: pin.target.y - window.scrollY };
                else if (element?.isConnected)
                    rect = element.getBoundingClientRect();
                const shown = !!rect && rect.width > 0 && rect.height > 0
                    && rect.x + rect.width > 0 && rect.y + rect.height > 0 && rect.x < window.innerWidth && rect.y < window.innerHeight;
                button.style.display = shown ? 'block' : 'none';
                if (!shown)
                    continue;
                button.style.left = `${Math.max(2, Math.min(rect.x - 14, window.innerWidth - 26))}px`;
                button.style.top = `${Math.max(2, Math.min(rect.y - 14, window.innerHeight - 26))}px`;
            }
        };
        const queue = () => { if (!frame)
            frame = requestAnimationFrame(() => { frame = 0; place(); }); };
        window.addEventListener('scroll', queue, { capture: true, passive: true });
        window.addEventListener('resize', queue, { passive: true });
        layer = {
            host, root, drawn, clicked: [], place,
            dispose() {
                window.removeEventListener('scroll', queue, true);
                window.removeEventListener('resize', queue);
                cancelAnimationFrame(frame);
                host.remove();
                delete scope.__cocPagePins;
            },
        };
        scope.__cocPagePins = layer;
    }
    const state = layer;
    if (!state.host.isConnected)
        (document.documentElement ?? document).appendChild(state.host);
    const keep = new Set(command.pins.map(pin => pin.id));
    for (const [id, { button }] of state.drawn)
        if (!keep.has(id)) {
            button.remove();
            state.drawn.delete(id);
        }
    for (const pin of command.pins) {
        let item = state.drawn.get(pin.id);
        if (!item) {
            const button = document.createElement('button');
            button.type = 'button';
            button.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                if (event.isTrusted && state.clicked.length < 32)
                    state.clicked.push(pin.id);
            });
            state.root.appendChild(button);
            item = { pin, button };
            state.drawn.set(pin.id, item);
        }
        item.pin = pin;
        if (!item.element?.isConnected)
            item.element = find(pin.target);
        const look = `${pin.number} ${pin.state} ${pin.active === true}`;
        if (item.look === look)
            continue;
        item.look = look;
        item.button.textContent = pin.state === 'fixed' ? '✓' : String(pin.number);
        item.button.setAttribute('aria-label', `Comment ${pin.number}`);
        Object.assign(item.button.style, {
            all: 'initial', visibility: 'inherit', position: 'fixed', boxSizing: 'border-box', minWidth: '24px', height: '24px', padding: '0 5px',
            border: '2px solid #ffffff', borderRadius: '12px', background: pin.state === 'fixed' ? '#1a7f4b' : '#5b4bdb',
            color: '#ffffff', font: '600 11px/20px system-ui, sans-serif', textAlign: 'center', cursor: 'pointer', pointerEvents: 'auto',
            boxShadow: pin.active ? '0 0 0 3px rgba(91,75,219,0.45)' : '0 1px 4px rgba(0,0,0,0.35)', zIndex: pin.active ? '1' : '0',
        });
    }
    const reveal = command.reveal ? state.drawn.get(command.reveal) : undefined;
    if (reveal?.element)
        reveal.element.scrollIntoView({ block: 'center', inline: 'nearest' });
    else if (reveal && !('tag' in reveal.pin.target)) {
        window.scrollTo({ left: window.scrollX, top: Math.max(0, reveal.pin.target.y - window.innerHeight / 2) });
    }
    state.place();
    return {
        gone: [...state.drawn.values()].filter(item => 'tag' in item.pin.target && !item.element).map(item => item.pin.id),
        clicked: state.clicked.splice(0),
    };
}
