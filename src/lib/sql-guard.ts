/**
 * Guardián del endpoint /api/sql (hallazgo de T-171, 22-dic-2026).
 *
 * Antes /api/sql ejecutaba CUALQUIER SQL (incluido INSERT/UPDATE/DELETE/DROP) con solo conocer una clave fija que viaja
 * escrita en el código que se descarga el navegador. Esta función decide qué SQL se acepta:
 *  - escritura: solo las 4 sentencias exactas que usa la configuración de la matriz de riesgo, y solo por POST;
 *  - lectura: un solo SELECT/WITH, sin comentarios, sin funciones de sistema, sin columnas de credenciales y sobre las
 *    tablas que el dashboard realmente usa. Además la lectura corre en una transacción de solo lectura (ver db.ts).
 * Todo lo demás se rechaza. Es una defensa en profundidad: la clave sigue siendo pública, así que lo que se gana es que
 * ya no se puede escribir ni leer fuera de las tablas del dashboard. El arreglo de fondo (sesión real del usuario y
 * consultas fijas en el servidor) queda como tarea aparte.
 */

export type VeredictoSql =
  | { ok: true; modo: "lectura" | "escritura" }
  | { ok: false; motivo: string };

/** Tablas que las consultas del dashboard leen (sacadas del código el 22-dic-2026). */
const TABLAS_PERMITIDAS = new Set([
  "client_tbl",
  "alert_tbl",
  "client_record_tbl",
  "risk_action_tbl",
  "risk_data_tbl",
  "dependence_tbl",
  "training_tbl",
  "training_progress_tbl",
  "users_app_tbl",
  "stadistics_usage_tbl",
  "paises_tbl",
  "ciudades_tbl",
]);

/** Funciones que pueden aparecer en FROM/JOIN. */
const FUNCIONES_PERMITIDAS = new Set([
  "generate_series",
  "unnest",
  "jsonb_array_elements",
  "jsonb_array_elements_text",
  "json_array_elements",
  "jsonb_each",
]);

/** Las únicas escrituras que hace el dashboard (RiskMatrixConfig), ya normalizadas. */
const ESCRITURAS_PERMITIDAS = new Set([
  "update risk_data_tbl set name = ?, description = ?, impact = ?, probability = ?, residual_impact = ?, residual_probability = ? where id = ?",
  "delete from risk_action_tbl where risk_id = ?",
  "insert into risk_action_tbl (risk_id, description, type, person, dependence_id, status) values (?, ?, ?, ?, ?, ?)",
  "insert into risk_data_tbl (name, description, impact, probability, residual_impact, residual_probability, status) values (?, ?, ?, ?, ?, ?, ?) returning id",
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** dependence_id: uno o varios UUID separados por coma. Se valida porque se usa para armar el nombre del schema. */
export function idsDependenciaValidos(valor: string | undefined): boolean {
  if (!valor) return true;
  return valor
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
    .every((id) => UUID.test(id));
}

function normalizar(sql: string): string {
  return sql
    .replace(/\s+/g, " ")
    .trim()
    .replace(/;$/, "")
    .trim()
    .toLowerCase();
}

/** Quita el contenido de los textos entre comillas simples para no confundirlo con SQL. */
function sinLiterales(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'/g, "''");
}

const PALABRAS_DE_ESCRITURA =
  /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|copy|call|do|execute|vacuum|lock|merge|into|reset)\b/;
const SISTEMA =
  /\bpg_\w+|information_schema|\bdblink\w*|\blo_\w+|\bset_config\b|\bcurrent_setting\b|\bnextval\b|\bsetval\b|\b(security|lexa)\s*\.|tenant-/;
const CREDENCIALES =
  /\b(password\w*|passwd|hash\w*|salt|secret\w*|token\w*|mfa\w*|otp\w*|api_?key)\b/;

function nombresDeCte(t: string): Set<string> {
  const nombres = new Set<string>();
  for (const m of t.matchAll(/\bwith\s+(?:recursive\s+)?"?(\w+)"?\s*(?:\([^)]*\))?\s+as\b/g)) nombres.add(m[1]);
  for (const m of t.matchAll(/,\s*"?(\w+)"?\s*(?:\([^)]*\))?\s+as\s*\(/g)) nombres.add(m[1]);
  return nombres;
}

export function evaluarSql(sql: unknown, permitirEscritura: boolean): VeredictoSql {
  if (typeof sql !== "string" || !sql.trim()) return { ok: false, motivo: "SQL vacío" };
  if (sql.length > 20000) return { ok: false, motivo: "SQL demasiado largo" };

  const norm = normalizar(sql);

  if (ESCRITURAS_PERMITIDAS.has(norm)) {
    return permitirEscritura
      ? { ok: true, modo: "escritura" }
      : { ok: false, motivo: "La escritura solo se permite por POST" };
  }

  const t = sinLiterales(norm);
  if (!/^(select|with)\b/.test(t)) return { ok: false, motivo: "Solo se permite SELECT" };
  if (t.includes(";")) return { ok: false, motivo: "Una sola sentencia por llamada" };
  if (/--|\/\*/.test(t)) return { ok: false, motivo: "No se permiten comentarios" };
  if (PALABRAS_DE_ESCRITURA.test(t)) return { ok: false, motivo: "Palabra no permitida en una lectura" };
  if (SISTEMA.test(t)) return { ok: false, motivo: "Acceso a objetos de sistema no permitido" };
  if (CREDENCIALES.test(t)) return { ok: false, motivo: "Columnas de credenciales no permitidas" };

  // Toda tabla *_tbl mencionada debe estar en la lista (cubre también las uniones con coma).
  for (const m of t.matchAll(/\b([a-z_][a-z0-9_]*_tbl)\b/g)) {
    if (!TABLAS_PERMITIDAS.has(m[1])) return { ok: false, motivo: `Tabla no permitida: ${m[1]}` };
  }

  // Todo lo que va después de FROM/JOIN debe ser tabla permitida, nombre de CTE o función permitida.
  const ctes = nombresDeCte(t);
  const paraFuentes = t
    .replace(/\bextract\s*\(\s*\w+\s+from\b/g, "extract(x,")
    .replace(/\bdistinct\s+from\b/g, "distinct_from")
    .replace(/\b(substring|trim|overlay|position)\s*\([^()]*?\bfrom\b/g, "$1(x,");
  for (const m of paraFuentes.matchAll(/\b(?:from|join)\s+("?[a-z_][\w-]*"?(?:\."?[\w-]+"?)?)\s*(\()?/g)) {
    const partes = m[1].replace(/"/g, "").split(".");
    const nombre = partes[partes.length - 1];
    if (partes.length > 1 && !["core", "data", "public"].includes(partes[0])) {
      return { ok: false, motivo: `Schema no permitido: ${partes[0]}` };
    }
    if (m[2]) {
      if (!FUNCIONES_PERMITIDAS.has(nombre)) return { ok: false, motivo: `Función no permitida: ${nombre}` };
    } else if (!TABLAS_PERMITIDAS.has(nombre) && !ctes.has(nombre)) {
      return { ok: false, motivo: `Tabla no permitida: ${nombre}` };
    }
  }

  return { ok: true, modo: "lectura" };
}
