import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE, motivoRechazo, sessionUser, verifyToken } from "@/lib/session";

export const runtime = "nodejs";

// Solo rutas propias del dashboard (evita usar este endpoint como redirección abierta).
const NEXT_RE = /^\/dashboard\/[a-z-]+(\?[A-Za-z0-9_\-=&%.]*)?$/;

/** El front abre el iframe con un formulario POST (token, next): el token no queda en la URL ni en los logs. */
export async function POST(request: NextRequest) {
  const form = await request.formData();
  const token = String(form.get("token") ?? "").replace(/^Bearer\s+/i, "");
  const next = String(form.get("next") ?? "");
  if (!NEXT_RE.test(next)) {
    return NextResponse.json({ error: "Destino inválido" }, { status: 400 });
  }

  // Location relativa: sirve igual si el dashboard está detrás de un prefijo (/dashboard).
  const response = new NextResponse(null, { status: 303, headers: { Location: `..${next}` } });
  const data = verifyToken(token);
  if (data && (await sessionUser(token))) {
    response.cookies.set(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      expires: new Date(data.exp * 1000),
    });
    return response;
  }

  const motivo = motivoRechazo(token);
  console.warn(`Sesión del dashboard rechazada: ${motivo}`);
  const rechazo = NextResponse.json({ error: "Sesión rechazada", motivo }, { status: 401 });
  rechazo.cookies.delete(SESSION_COOKIE);
  return rechazo;
}
