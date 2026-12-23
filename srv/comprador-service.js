'use strict';

const cds = require('@sap/cds');
const { SELECT, UPDATE } = cds.ql;
const N = require('./lib/negocio');
const S4 = require('./lib/s4-hes-client');

// Toma exclusiva: solo una decisión puede pasar la solicitud de EnRevision a Procesando.
// Si la UPDATE no afecta filas, otra decisión ya la tomó (ETag/estado).
async function tomarExclusiva(Solicitudes, sol, desde, hasta, extra = {}) {
    return N.transicion(Solicitudes, sol, desde, hasta, extra);
}

async function procesarHES(srv, sol, usuario, enNombreDe) {
    const { Solicitudes, Posiciones, Lineas } = srv.entities;
    const posiciones = await SELECT.from(Posiciones).where({ solicitud_ID: sol.ID });
    const lineas = await SELECT.from(Lineas).where({ posicion_ID: { in: posiciones.map(p => p.ID) } });

    // 1. Simulación de todas las posiciones antes de grabar.
    for (const p of posiciones) {
        try {
            await S4.simularHES(sol.ebeln, p.ebelp);
        } catch (e) {
            return fallaSAP(srv, sol, usuario, enNombreDe, e.message);
        }
    }

    // 2. Una HES por posición. La referencia externa deja el reintento idempotente.
    for (const p of posiciones) {
        if (p.hesNumero) continue; // ya creada en un intento anterior
        const referencia = N.referenciaHES(sol, p.ebelp);
        try {
            const previa = await S4.buscarHESPorReferencia(referencia);
            const hes = previa ?? await S4.crearHES({ ebeln: sol.ebeln, ebelp: p.ebelp, referencia, identidad: enNombreDe });
            await UPDATE(Posiciones).set({ hesNumero: hes.hesNumero, docMaterial: hes.docMaterial }).where({ ID: p.ID });
        } catch (e) {
            return fallaSAP(srv, sol, usuario, enNombreDe, e.message);
        }
    }

    await UPDATE(Solicitudes).set({ estado: N.ESTADO.Aprobada, errorSAP: null }).where({ ID: sol.ID });
    await N.registrar(sol.ID, 'HESCreada', usuario, enNombreDe, `${posiciones.length} HES`);
    // TODO: notificación por mail al proveedor (HES generada).
    return SELECT.one.from(Solicitudes).where({ ID: sol.ID });
}

async function fallaSAP(srv, sol, usuario, enNombreDe, mensaje) {
    const { Solicitudes } = srv.entities;
    await UPDATE(Solicitudes).set({ estado: N.ESTADO.ErrorSAP, errorSAP: String(mensaje).slice(0, 500) }).where({ ID: sol.ID });
    await N.registrar(sol.ID, 'ErrorSAP', usuario, enNombreDe, mensaje);
    return SELECT.one.from(Solicitudes).where({ ID: sol.ID });
}

module.exports = class CompradorService extends cds.ApplicationService {

    async init() {
        const { Bandeja, Solicitudes, Historial } = this.entities;

        // La bandeja muestra solo solicitudes de grupos de compras donde el usuario es liberador vigente.
        this.before('READ', Bandeja, async req => {
            if (req.user.is('CertSoporte')) return;
            const ekgrps = await N.ekgrpsDeUsuario(req.user.id);
            req.query.where({ ekgrp: { in: ekgrps.length ? ekgrps : [''] } });
        });

        this.on('aprobar', Solicitudes, async req => {
            const sol = await SELECT.one.from(Solicitudes).where({ ID: N.idDe(req) });
            if (!sol) return req.reject(404, 'Solicitud no encontrada');
            const lib = await N.liberadorDe(req.user.id, sol.ekgrp);
            if (!lib) return req.reject(403, 'No es liberador vigente para este grupo de compras');
            if (sol.estado !== N.ESTADO.EnRevision) return req.reject(409, 'La solicitud ya fue decidida');

            const toma = await tomarExclusiva(Solicitudes, sol, N.ESTADO.EnRevision, N.ESTADO.Procesando, {
                decididoPor: req.user.id, enNombreDe: lib.enNombreDe
            });
            if (!toma) return req.reject(409, 'La solicitud ya fue decidida por otro liberador');

            await N.registrar(sol.ID, 'Aprobada', req.user.id, lib.enNombreDe, lib.rol);
            return procesarHES(this, { ...sol, ebeln: sol.ebeln }, req.user.id, lib.enNombreDe);
        });

        this.on('rechazar', Solicitudes, async req => {
            const sol = await SELECT.one.from(Solicitudes).where({ ID: N.idDe(req) });
            if (!sol) return req.reject(404, 'Solicitud no encontrada');
            const lib = await N.liberadorDe(req.user.id, sol.ekgrp);
            if (!lib) return req.reject(403, 'No es liberador vigente para este grupo de compras');
            if (!req.data.motivo) return req.reject(400, 'El motivo es obligatorio');

            // Primera decisión definitiva gana: el rechazo también exige EnRevision.
            const n = await N.transicion(Solicitudes, sol, N.ESTADO.EnRevision, N.ESTADO.Rechazada, {
                motivoRechazo: req.data.motivo, decididoPor: req.user.id, enNombreDe: lib.enNombreDe
            });
            if (!n) return req.reject(409, 'La solicitud ya fue decidida');

            await N.registrar(sol.ID, 'Rechazada', req.user.id, lib.enNombreDe, req.data.motivo);
            // TODO: notificación por mail al proveedor (rechazo).
            return SELECT.one.from(Solicitudes).where({ ID: sol.ID });
        });

        // Reproceso de ErrorSAP: solo CertSoporte.
        this.on('reprocesar', Solicitudes, async req => {
            const sol = await SELECT.one.from(Solicitudes).where({ ID: N.idDe(req) });
            if (!sol) return req.reject(404, 'Solicitud no encontrada');
            if (sol.estado !== N.ESTADO.ErrorSAP) return req.reject(409, 'Solo se reprocesan solicitudes con ErrorSAP');

            const toma = await tomarExclusiva(Solicitudes, sol, N.ESTADO.ErrorSAP, N.ESTADO.Procesando);
            if (!toma) return req.reject(409, 'La solicitud ya está siendo reprocesada');

            await N.registrar(sol.ID, 'Reprocesada', req.user.id, sol.enNombreDe, null);
            return procesarHES(this, sol, req.user.id, sol.enNombreDe);
        });

        return super.init();
    }
};
