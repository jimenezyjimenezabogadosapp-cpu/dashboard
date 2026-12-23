/**
 * Sesión real del usuario en el dashboard (T-190). El token es el mismo JWT del API (HS256, variable JWT_KEY);
 * llega una vez por POST a /api/session y queda en una cookie httpOnly. El rol y la dependencia salen de la BD,
 * nunca de lo que mande el navegador.
 */
import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { query } from "@/lib/db";

export const SESSION_COOKIE = "lex_dash";

export interface SessionUser {
  role: string;
  dependenceId: string;
  cross: boolean;
}

/** Con DASHBOARD_REQUIRE_SESSION=true la clave x-user-key deja de servir. */
export const sessionRequired = () => process.env.DASHBOARD_REQUIRE_SESSION === "true";

export function verifyToken(token: string): { sub: string; exp: number } | null {
  const secret = process.env.JWT_KEY;
  if (!secret) return null;
  const [header, payload, signature, extra] = token.split(".");
  if (!header || !payload || !signature || extra !== undefined) return null;
  try {
    const { alg } = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
    if (alg !== "HS256") return null;
    const expected = createHmac("sha256", secret).update(`${header}.${payload}`).digest();
    const given = Buffer.from(signature, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    // Las cuentas-agente de LEXA no usan el dashboard.
    if (typeof data.sub !== "string" || typeof data.exp !== "number" || data.agent === true) return null;
    if (data.exp * 1000 <= Date.now()) return null;
    return { sub: data.sub, exp: data.exp };
  } catch {
    return null;
  }
}

/** Por qué no se pudo abrir la sesión, sin revelar datos: sirve para saber qué corregir en el despliegue. */
export function motivoRechazo(token: string): string {
  if (!process.env.JWT_KEY) return "Falta la variable JWT_KEY en el dashboard";
  if (!token) return "No llegó el token (vuelve a iniciar sesión)";
  if (verifyToken(token)) return "El token es válido, pero el usuario no existe o está inactivo en la base de este dashboard";
  try {
    const { exp } = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    if (exp * 1000 <= Date.now()) return "El token está vencido (vuelve a iniciar sesión)";
  } catch {
    return "El token no tiene el formato esperado";
  }
  return "La firma no coincide: JWT_KEY del dashboard es distinta a la del API";
}

export async function sessionUser(token: string): Promise<SessionUser | null> {
  const data = verifyToken(token);
  if (!data) return null;
  const rows = await query(
    "SELECT role, dependence_id, status FROM users_app_tbl WHERE lower(email) = lower(?) LIMIT 1",
    [data.sub],
    undefined,
    { soloLectura: true },
  );
  const row = rows[0];
  if (!row || row.status === false) return null;
  const role = String(row.role || "").toUpperCase();
  // Mismo criterio y mismo valor por defecto que AccessGuard del API.
  const crossEmails = (process.env.CROSS_DEPENDENCE_EMAILS ?? "germanjimenez@hjimenezabogados.com")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return {
    role,
    dependenceId: String(row.dependence_id || "").toLowerCase(),
    cross: role === "SUPER" || crossEmails.includes(data.sub.toLowerCase()),
  };
}

/**
 * Dependencia con la que de verdad se consulta. Quien no es de acceso cruzado queda amarrado a la suya
 * (más las de pruebas, solo el ADMIN de la Sergio), pida lo que pida. null = no puede consultar nada.
 */
export function scopeDependence(user: SessionUser, requested?: string): { id?: string } | null {
  if (user.cross) return { id: requested };
  if (!user.dependenceId) return null;
  const allowed = [user.dependenceId];
  if (user.role === "ADMIN" && user.dependenceId === "aca24624-3b73-4a53-8abe-31609309fed8") {
    allowed.push(...(process.env.ADMIN_TEST_DEPENDENCES ?? "").split(",").map((d) => d.trim().toLowerCase()));
  }
  const ids = (requested ?? "")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter((d) => d && allowed.includes(d));
  return { id: ids.length ? ids.join(",") : user.dependenceId };
}
