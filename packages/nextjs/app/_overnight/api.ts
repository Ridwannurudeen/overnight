export async function post<T>(route: string, body: object, token?: string): Promise<T> {
  const response = await fetch("/api/overnight/" + route, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { "x-admin-token": token } : {}) },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(typeof payload?.error === "string" ? payload.error : "The request could not be completed.");
  if (payload === null) throw new Error("The server reply could not be read. Try again.");
  return payload as T;
}
export const errorText = (error: unknown) =>
  error instanceof Error && error.name !== "TypeError" ? error.message : "The server could not be reached. Try again.";
