declare global {
  interface Window {
    WebApp?: { initData?: string }
  }
}

export function getMaxLaunchData() {
  const fragment = new URLSearchParams(window.location.hash.slice(1))
  return fragment.get('WebAppData') || window.WebApp?.initData || ''
}
