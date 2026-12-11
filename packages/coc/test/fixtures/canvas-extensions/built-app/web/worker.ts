self.onmessage = (event: MessageEvent<number[]>) => {
    const [a, b] = event.data;
    self.postMessage(a * b);
};
