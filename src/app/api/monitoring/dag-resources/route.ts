import {
  getDagResources,
  InvalidRunIdError,
  RunNotFoundError,
} from "@/lib/dag-resources/source";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const headers = { "Cache-Control": "no-store" };
  const params = new URL(request.url).searchParams;
  const runId = params.get("runId");

  try {
    const payload = getDagResources(runId);
    return Response.json(payload, { headers });
  } catch (error) {
    if (error instanceof InvalidRunIdError) {
      return Response.json({ error: "Invalid runId" }, { status: 400, headers });
    }
    if (error instanceof RunNotFoundError) {
      return Response.json({ error: "Run not found" }, { status: 404, headers });
    }
    return Response.json(
      { error: "DAG resource telemetry is temporarily unavailable." },
      { status: 503, headers },
    );
  }
}
