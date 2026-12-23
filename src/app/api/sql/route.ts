import { NextRequest, NextResponse } from "next/server";
import { query } from "@/lib/db";
import { evaluarSql, idsDependenciaValidos } from "@/lib/sql-guard";
import { SESSION_COOKIE, SessionUser, scopeDependence, sessionRequired, sessionUser } from "@/lib/session";

export const runtime = "nodejs";

/** Sesión del usuario (cookie). La clave x-user-key solo vale mientras no se exija sesión. */
async function authenticate(request: NextRequest): Promise<{ user: SessionUser | null } | null> {
  const token = request.cookies.get(SESSION_COOKIE)?.value;
  const user = token ? await sessionUser(token) : null;
  if (user) return { user };
  if (sessionRequired()) return null;
  const expectedKey =
    process.env.DASHBOARD_USER_KEY ?? "019bdbff-d27c-7583-b76f-80edd5ae064e";
  return request.nextUrl.searchParams.get("x-user-key") === expectedKey ? { user: null } : null;
}

/**
 * Endpoint para ejecutar SQL con autenticación por query param x-user-key
 * GET /api/sql?x-user-key=...&query=...
 * POST /api/sql?x-user-key=...
 * Body: { sql: string, params?: any[] }
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const auth = await authenticate(request);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const sqlQuery = searchParams.get("query");

    if (typeof sqlQuery !== "string" || !sqlQuery.trim()) {
      return NextResponse.json(
        { error: "SQL query is required and must be a non-empty string" },
        { status: 400 },
      );
    }

    const dependenceId = searchParams.get("dependence_id") || undefined;
    if (!idsDependenciaValidos(dependenceId)) {
      return NextResponse.json({ error: "dependence_id inválido" }, { status: 400 });
    }
    // GET es solo lectura: nunca escribe, aunque el SQL sea una de las escrituras permitidas por POST.
    const veredicto = evaluarSql(sqlQuery, false);
    if (!veredicto.ok) {
      return NextResponse.json({ error: "SQL no permitido", details: veredicto.motivo }, { status: 403 });
    }
    const scope = auth.user ? scopeDependence(auth.user, dependenceId) : { id: dependenceId };
    if (!scope) {
      return NextResponse.json({ error: "Sin dependencia" }, { status: 403 });
    }
    const results = await query(sqlQuery, [], scope.id, { soloLectura: true });

    return NextResponse.json(results);
  } catch (error) {
    console.error("SQL API error:", error);
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json(
      { error: "Database error", details: message },
      { status: 500 },
    );
  }
}
export async function POST(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const auth = await authenticate(request);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await request.json();
    const { sql, params = [], dependence_id: dependenceId } = body;

    if (typeof sql !== "string" || !sql.trim()) {
      return NextResponse.json(
        { error: "SQL query is required and must be a non-empty string" },
        { status: 400 },
      );
    }

    const depId = typeof dependenceId === "string" ? dependenceId : undefined;
    if (!idsDependenciaValidos(depId)) {
      return NextResponse.json({ error: "dependence_id inválido" }, { status: 400 });
    }
    const veredicto = evaluarSql(sql, true);
    if (!veredicto.ok) {
      return NextResponse.json({ error: "SQL no permitido", details: veredicto.motivo }, { status: 403 });
    }
    const scope = auth.user ? scopeDependence(auth.user, depId) : { id: depId };
    if (!scope) {
      return NextResponse.json({ error: "Sin dependencia" }, { status: 403 });
    }
    const results = await query(sql, Array.isArray(params) ? params : [], scope.id, {
      soloLectura: veredicto.modo === "lectura",
    });

    return NextResponse.json({
      success: true,
      data: results,
      rowCount: Array.isArray(results) ? results.length : 0,
    });
  } catch (error) {
    console.error("SQL API error:", error);
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json(
      { error: "Database error", details: message },
      { status: 500 },
    );
  }
}
