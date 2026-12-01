export async function readReadiness(request = fetch) {
  try {
    const response = await request('/api/ready', { signal: AbortSignal.timeout(6000) });
    return response.ok && (await response.json()).status === 'ready' ? 'ready' : 'unavailable';
  } catch {
    return 'unavailable';
  }
}
