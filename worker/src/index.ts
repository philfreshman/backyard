const notFound = () => new Response("not found", { status: 404 });

const routes: Record<string, Partial<Record<string, () => Response>>> = {
  "/health": { GET: () => new Response("ok") },
};

export default {
  async fetch(request: Request): Promise<Response> {
    const route = routes[new URL(request.url).pathname];
    if (!route) return notFound();

    const handle = route[request.method];
    if (!handle) {
      return new Response("method not allowed", {
        status: 405,
        headers: { allow: Object.keys(route).join(", ") },
      });
    }
    return handle();
  },
} satisfies ExportedHandler;
