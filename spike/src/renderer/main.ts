declare global {
  interface Window {
    spike: { info: () => Promise<Record<string, unknown>> };
  }
}

const el = document.getElementById('info');
void window.spike.info().then((info) => {
  if (el) el.textContent = JSON.stringify(info, null, 2);
});

export {};
