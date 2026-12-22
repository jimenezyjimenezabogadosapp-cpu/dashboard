// Pruebas del guardián de /api/sql. Se corren con: node --test src/lib/sql-guard.test.mjs
// (Node 22.18+ ejecuta el .ts directamente). Ver src/lib/sql-guard.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { evaluarSql, idsDependenciaValidos } from "./sql-guard.ts";

const lectura = (sql) => evaluarSql(sql, false);
const escritura = (sql) => evaluarSql(sql, true);

test("lecturas normales del dashboard pasan", () => {
  assert.deepEqual(lectura("SELECT id, name FROM dependence_tbl ORDER BY name ASC"), { ok: true, modo: "lectura" });
  assert.equal(
    lectura(
      "SELECT c.name, COUNT(*) AS total FROM client_tbl c LEFT JOIN alert_tbl a ON a.client_id = c.id WHERE c.created_at >= '2026-01-01' GROUP BY c.name",
    ).ok,
    true,
  );
  assert.equal(
    lectura(
      "WITH base AS (SELECT id FROM client_tbl), otra AS (SELECT id FROM base) SELECT EXTRACT(YEAR FROM now()) AS anio, COUNT(*) FROM otra",
    ).ok,
    true,
  );
  assert.equal(lectura("SELECT g FROM generate_series(1, 12) g").ok, true);
  assert.equal(lectura("SELECT * FROM core.dependence_tbl").ok, true);
});

test("un texto con palabras prohibidas dentro de comillas no molesta", () => {
  assert.equal(lectura("SELECT id FROM client_tbl WHERE name = 'drop table; -- x'").ok, true);
});

test("escribir o borrar con SELECT disfrazado se rechaza", () => {
  for (const sql of [
    "DROP TABLE client_tbl",
    "DELETE FROM client_tbl",
    "UPDATE client_tbl SET name = 'x'",
    "INSERT INTO client_tbl (name) VALUES ('x')",
    "SELECT 1; DROP TABLE client_tbl",
    "SELECT 1; SELECT 2",
    "SELECT id INTO nueva FROM client_tbl",
    "WITH x AS (DELETE FROM client_tbl RETURNING id) SELECT * FROM x",
    "COPY client_tbl TO '/tmp/x'",
    "SELECT 1 -- comentario",
    "SELECT /* x */ 1",
  ]) {
    assert.equal(lectura(sql).ok, false, sql);
    assert.equal(escritura(sql).ok, false, sql);
  }
});

test("tablas y esquemas fuera de la lista se rechazan", () => {
  for (const sql of [
    "SELECT * FROM mfa_info",
    "SELECT * FROM security.mfa",
    "SELECT * FROM lexa.alert_tbl",
    "SELECT * FROM information_schema.tables",
    "SELECT * FROM pg_user",
    "SELECT usename, passwd FROM pg_shadow",
    "SELECT * FROM client_tbl c, otra_tabla_tbl o",
    "SELECT * FROM client_tbl c, mfa_info m",
    "SELECT password FROM users_app_tbl",
    "SELECT token FROM users_app_tbl",
    "SELECT * FROM otra_cosa",
    "SELECT pg_read_file('/etc/passwd')",
    "SELECT * FROM dblink('x', 'select 1') AS t(a int)",
    "SELECT * FROM \"tenant-00000000-0000-0000-0000-000000000000\".client_tbl",
    "SELECT * FROM public_extra.client_tbl",
    "SELECT set_config('search_path', 'security', false)",
  ]) {
    assert.equal(lectura(sql).ok, false, sql);
  }
});

test("solo las 4 escrituras de la matriz de riesgo, y solo por POST", () => {
  const permitidas = [
    "UPDATE risk_data_tbl SET name = ?, description = ?, impact = ?, probability = ?, residual_impact = ?, residual_probability = ? WHERE id = ?",
    "DELETE FROM risk_action_tbl WHERE risk_id = ?",
    "INSERT INTO risk_action_tbl (risk_id, description, type, person, dependence_id, status) VALUES (?, ?, ?, ?, ?, ?)",
    "INSERT INTO risk_data_tbl (name, description, impact, probability, residual_impact, residual_probability, status) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id",
  ];
  for (const sql of permitidas) {
    assert.deepEqual(escritura(sql), { ok: true, modo: "escritura" }, sql);
    assert.equal(lectura(sql).ok, false, "GET no puede escribir: " + sql);
    // con espacios y saltos de línea distintos también es la misma sentencia
    assert.equal(escritura(sql.replace(/ /g, "\n  ")).ok, true);
  }
  // cualquier variante distinta se rechaza
  assert.equal(escritura("DELETE FROM risk_action_tbl").ok, false);
  assert.equal(escritura("DELETE FROM risk_action_tbl WHERE risk_id = ? OR 1=1").ok, false);
  assert.equal(escritura("DELETE FROM risk_action_tbl WHERE risk_id = ?; DROP TABLE client_tbl").ok, false);
  assert.equal(escritura("UPDATE risk_data_tbl SET name = ? WHERE id = ?").ok, false);
});

test("SQL vacío, no texto o enorme", () => {
  assert.equal(lectura("").ok, false);
  assert.equal(lectura(undefined).ok, false);
  assert.equal(lectura("SELECT 1 FROM client_tbl WHERE x = '" + "a".repeat(30000) + "'").ok, false);
});

test("dependence_id solo acepta UUID (se usa para armar el nombre del schema)", () => {
  assert.equal(idsDependenciaValidos(undefined), true);
  assert.equal(idsDependenciaValidos("0199aaaa-bbbb-cccc-dddd-eeeeffff0000"), true);
  assert.equal(
    idsDependenciaValidos("0199aaaa-bbbb-cccc-dddd-eeeeffff0000, 0199aaaa-bbbb-cccc-dddd-eeeeffff0001"),
    true,
  );
  assert.equal(idsDependenciaValidos('x", security, "y'), false);
  assert.equal(idsDependenciaValidos("0199aaaa-bbbb-cccc-dddd-eeeeffff0000,abc"), false);
});
