'use strict';

const cds = require('@sap/cds');
const { SELECT, INSERT, UPDATE } = cds.ql;

const TZ = 'America/Argentina/Buenos_Aires';

const ESTADO = Object.freeze({
    Borrador: 'Borrador',
    EnRevision: 'EnRevision',
    Procesando: 'Procesando',
    ErrorSAP: 'ErrorSAP',
    Aprobada: 'Aprobada',
    Rechazada: 'Rechazada'
});

// Estados que consumen saldo de la línea de servicio de la OC.
const ESTADOS_COMPROMETIDOS = [ESTADO.Aprobada, ESTADO.EnRevision, ESTADO.Procesando, ESTADO.ErrorSAP];

// Vista del proveedor: 4 estados visibles (Procesando y ErrorSAP se muestran como "En revisión").
const VISTA_PROVEEDOR = Object.freeze({
    [ESTADO.EnRevision]: 'En revisión',
    [ESTADO.Procesando]: 'En revisión',
    [ESTADO.ErrorSAP]: 'En revisión'
});

function hoyBA(now = new Date()) {
    // en-CA devuelve YYYY-MM-DD; la vigencia se evalúa en hora de Buenos Aires.
    return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function uuid() {
    return cds.utils.uuid();
}

// 10 caracteres: entra en ESSR-LBLNE junto con '-' y el ebelp (16 en total).
function nuevoNumero() {
    return 'CH' + Date.now().toString(36).toUpperCase().slice(-8);
}

function referenciaHES(solicitud, ebelp) {
    // TODO (validación QAS): confirmar que EXT_NUMBER se graba en ESSR-LBLNE (16 car.)
    // y que el texto breve de 40 car. es aceptado por Funcional SAP. Requiere una HES de prueba en QAS.
    return `${solicitud.numero}-${ebelp}`;
}

// Transición de estado con toma exclusiva por estado y ETag (version).
// Devuelve la cantidad de filas afectadas: 0 si otra decisión ya cambió la solicitud.
async function transicion(Entidad, sol, desde, hasta, extra = {}) {
    return UPDATE(Entidad).set({ ...extra, estado: hasta, version: (sol.version ?? 1) + 1 })
        .where({ ID: sol.ID, estado: desde, version: sol.version ?? 1 });
}

function idDe(req) {
    const k = req.params?.[0];
    return typeof k === 'object' ? k.ID : k;
}

async function liberadoresVigentes(ekgrp, fecha = hoyBA()) {
    const { Liberadores } = cds.entities('sacde.hes');
    return SELECT.from(Liberadores).where({ ekgrp, desde: { '<=': fecha }, hasta: { '>=': fecha } });
}

// Devuelve el rol del usuario para el EKGRP, o null si no es liberador vigente.
// Si es suplente, la decisión se registra en nombre del titular.
async function liberadorDe(usuario, ekgrp) {
    const vigentes = await liberadoresVigentes(ekgrp);
    const yo = vigentes.find(l => l.usuario === usuario);
    if (!yo) return null;
    if (yo.rol === 'Titular') return { rol: 'Titular', enNombreDe: usuario };
    return { rol: 'Suplente', enNombreDe: yo.titular || usuario };
}

async function ekgrpsDeUsuario(usuario) {
    const { Liberadores } = cds.entities('sacde.hes');
    const hoy = hoyBA();
    const rows = await SELECT.from(Liberadores).where({ usuario, desde: { '<=': hoy }, hasta: { '>=': hoy } });
    return [...new Set(rows.map(r => r.ekgrp))];
}

// Saldo = cantidad de la OC - cantidades ya comprometidas en solicitudes no rechazadas ni borrador.
async function saldoDisponible(ebeln, ebelp, lineaServicio, cantidadOC) {
    const { Lineas } = cds.entities('sacde.hes');
    const usadas = await SELECT.from(Lineas).where({
        ebeln,
        ebelp,
        lineaServicio,
        'posicion.solicitud.estado': { in: ESTADOS_COMPROMETIDOS }
    });
    const total = usadas.reduce((acc, l) => acc + Number(l.cantidad), 0);
    return Number(cantidadOC) - total;
}

// Importe ya comprometido en solicitudes no rechazadas ni borrador de la misma OC.
async function importeComprometido(ebeln, excluirSolicitudID) {
    const { Posiciones } = cds.entities('sacde.hes');
    const rows = await SELECT.from(Posiciones).columns('solicitud_ID', 'importe').where({
        'solicitud.ebeln': ebeln,
        'solicitud.estado': { in: ESTADOS_COMPROMETIDOS }
    });
    return rows
        .filter(r => r.solicitud_ID !== excluirSolicitudID)
        .reduce((acc, r) => acc + Number(r.importe ?? 0), 0);
}

// Monto disponible del contrato = monto de la OC - importes comprometidos.
async function montoDisponible(oc, excluirSolicitudID = null) {
    const usado = await importeComprometido(oc.ebeln, excluirSolicitudID);
    return Math.round((Number(oc.montoContrato) - usado) * 100) / 100;
}

async function ocConSaldo(oc) {
    const posiciones = [];
    for (const p of oc.posiciones) {
        const lineas = [];
        for (const l of p.lineas) {
            lineas.push({
                lineaServicio: l.lineaServicio,
                cantidadOC: l.cantidad,
                saldoDisponible: await saldoDisponible(oc.ebeln, p.ebelp, l.lineaServicio, l.cantidad)
            });
        }
        posiciones.push({
            ebelp: p.ebelp,
            textoBreve: p.textoBreve,
            unidadMedida: p.unidadMedida,
            precioUnitario: p.precioUnitario,
            lineas
        });
    }
    return {
        ebeln: oc.ebeln,
        ekgrp: oc.ekgrp,
        proveedor: oc.proveedor,
        vigenteDesde: oc.vigenteDesde,
        vigenteHasta: oc.vigenteHasta,
        montoContrato: oc.montoContrato,
        montoDisponible: await montoDisponible(oc),
        posiciones
    };
}

async function registrar(solicitudID, accion, usuario, enNombreDe, detalle) {
    const { Historial } = cds.entities('sacde.hes');
    await INSERT.into(Historial).entries({
        ID: uuid(),
        solicitud_ID: solicitudID,
        fecha: new Date().toISOString(),
        accion,
        usuario,
        enNombreDe: enNombreDe ?? null,
        detalle: detalle ? String(detalle).slice(0, 500) : null
    });
}

module.exports = {
    ESTADO,
    VISTA_PROVEEDOR,
    idDe,
    transicion,
    uuid,
    nuevoNumero,
    referenciaHES,
    hoyBA,
    liberadoresVigentes,
    liberadorDe,
    ekgrpsDeUsuario,
    saldoDisponible,
    importeComprometido,
    montoDisponible,
    ocConSaldo,
    registrar
};
