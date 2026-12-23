'use strict';

const cds = require('@sap/cds');
const { SELECT, UPDATE } = cds.ql;
const N = require('./lib/negocio');
const S4 = require('./lib/s4-hes-client');

module.exports = class ProveedorService extends cds.ApplicationService {

    async init() {
        const { Solicitudes, Posiciones, Lineas } = this.entities;

        this.on('consultarOC', async req => {
            const oc = await S4.leerOC(req.data.ebeln);
            if (!oc) return req.reject(404, `OC ${req.data.ebeln} no encontrada`);
            return N.ocConSaldo(oc);
        });

        // Estado visible: Procesando y ErrorSAP se muestran como "En revisión".
        this.after('READ', Solicitudes, rows => {
            const lista = Array.isArray(rows) ? rows : [rows];
            for (const r of lista) {
                if (!r) continue;
                r.estadoVisible = N.VISTA_PROVEEDOR[r.estado] ?? r.estado;
            }
        });

        // Un proveedor solo ve sus solicitudes.
        this.before('READ', Solicitudes, req => {
            // TODO: filtrar por proveedor del usuario IAS cuando Compras cargue GU_CERT_PROVEEDOR.
        });

        // Validaciones al crear o modificar un borrador.
        this.before(['CREATE', 'UPDATE'], Solicitudes, async req => {
            if (req.data.estado && req.data.estado !== N.ESTADO.Borrador) {
                return req.reject(400, 'El estado lo controla el sistema');
            }
            // US-C07: la identificación es obligatoria; referencia y observación son opcionales.
            if (req.event === 'CREATE' || 'identificacion' in req.data) {
                if (!String(req.data.identificacion ?? '').trim()) {
                    return req.reject(400, 'Indique la identificación de la solicitud');
                }
            }
        });

        this.on('enviar', Solicitudes, async req => {
            const sol = await SELECT.one.from(Solicitudes).where({ ID: N.idDe(req) });
            if (!sol) return req.reject(404, 'Solicitud no encontrada');
            if (sol.estado !== N.ESTADO.Borrador) return req.reject(409, 'Solo se envían borradores');

            const posiciones = await SELECT.from(Posiciones).where({ solicitud_ID: sol.ID });
            if (!posiciones.length) return req.reject(400, 'La solicitud no tiene posiciones');

            const oc = await S4.leerOC(sol.ebeln);
            if (!oc) return req.reject(404, `OC ${sol.ebeln} no encontrada`);

            // Bloqueo: el EKGRP de la OC debe tener al menos un liberador vigente.
            const liberadores = await N.liberadoresVigentes(oc.ekgrp);
            if (!liberadores.length) {
                return req.reject(409, `El grupo de compras ${oc.ekgrp} no tiene liberadores vigentes. Contacte a Compras.`);
            }

            // Período certificado dentro de la vigencia de la OC.
            if (!String(sol.identificacion ?? '').trim()) return req.reject(400, 'Indique la identificación de la solicitud');
            if (!sol.periodoDesde || !sol.periodoHasta) return req.reject(400, 'Indique el período certificado');
            if (sol.periodoDesde > sol.periodoHasta) return req.reject(400, 'El período desde es posterior al hasta');
            if (sol.periodoDesde < oc.vigenteDesde || sol.periodoHasta > oc.vigenteHasta) {
                return req.reject(400, `El período está fuera de la vigencia de la OC (${oc.vigenteDesde} a ${oc.vigenteHasta})`);
            }

            // Saldo por línea de servicio y cálculo de importe por posición (cantidad × precio unitario de la OC).
            const lineas = await SELECT.from(Lineas).where({ posicion_ID: { in: posiciones.map(p => p.ID) } });
            for (const l of lineas) {
                // US-C09: en meses (MES) la cantidad es entera; en horas (HS) admite decimales.
                const opUM = oc.posiciones.find(x => x.ebelp === l.ebelp);
                if (opUM?.unidadMedida === 'MES' && !Number.isInteger(Number(l.cantidad))) {
                    return req.reject(400, `La posición ${l.ebelp} se mide en meses (MES): la cantidad debe ser un número entero`);
                }
                const saldo = await N.saldoDisponible(sol.ebeln, l.ebelp, l.lineaServicio, await cantidadOC(oc, l.ebelp, l.lineaServicio));
                if (Number(l.cantidad) > saldo) {
                    return req.reject(400, `Cantidad ${l.cantidad} supera el saldo ${saldo} en posición ${l.ebelp}, línea ${l.lineaServicio}`);
                }
            }

            const ocPos = new Map(oc.posiciones.map(p => [p.ebelp, p]));
            let totalSolicitud = 0;
            for (const p of posiciones) {
                const op = ocPos.get(p.ebelp);
                if (!op) return req.reject(400, `La posición ${p.ebelp} ya no existe en la OC`);
                const cantidadPos = lineas.filter(l => l.posicion_ID === p.ID).reduce((acc, l) => acc + Number(l.cantidad), 0);
                const importe = Math.round(cantidadPos * Number(op.precioUnitario) * 100) / 100;
                totalSolicitud += importe;
                await UPDATE(Posiciones).set({ importe, unidadMedida: op.unidadMedida, precioUnitario: op.precioUnitario }).where({ ID: p.ID });
            }

            // El total no puede superar el monto disponible del contrato.
            const disponible = await N.montoDisponible(oc, sol.ID);
            if (totalSolicitud > disponible) {
                return req.reject(400, `El importe ${totalSolicitud.toFixed(2)} supera el monto disponible del contrato ${disponible.toFixed(2)}`);
            }

            // Cambio de estado con condición: evita enviar dos veces la misma solicitud.
            const n = await N.transicion(Solicitudes, sol, N.ESTADO.Borrador, N.ESTADO.EnRevision,
                { numero: N.nuevoNumero(), ekgrp: oc.ekgrp, proveedor: oc.proveedor });
            if (!n) return req.reject(409, 'La solicitud ya fue enviada');

            await N.registrar(sol.ID, 'Enviada', req.user.id, null, `OC ${sol.ebeln}`);
            // TODO: notificación por mail a titulares y suplentes vigentes del EKGRP (mapeo EKGRP → usuario IAS pendiente).

            const enviada = await SELECT.one.from(Solicitudes).where({ ID: sol.ID });
            enviada.estadoVisible = N.VISTA_PROVEEDOR[enviada.estado] ?? enviada.estado;
            return enviada;
        });

        this.on('clonar', Solicitudes, async req => {
            const sol = await SELECT.one.from(Solicitudes).where({ ID: N.idDe(req) });
            if (!sol) return req.reject(404, 'Solicitud no encontrada');
            if (sol.estado !== N.ESTADO.Rechazada) return req.reject(409, 'Solo se clonan solicitudes rechazadas');

            const nueva = await INSERTAR_BORRADOR(this, sol);
            await N.registrar(nueva.ID, 'Clonada', req.user.id, null, `Desde ${sol.ID}`);
            const clon = await SELECT.one.from(Solicitudes).where({ ID: nueva.ID });
            clon.estadoVisible = N.VISTA_PROVEEDOR[clon.estado] ?? clon.estado;
            return clon;
        });

        return super.init();
    }
};

async function cantidadOC(oc, ebelp, lineaServicio) {
    const p = oc.posiciones.find(x => x.ebelp === ebelp);
    const l = p?.lineas.find(x => x.lineaServicio === lineaServicio);
    return l ? l.cantidad : 0;
}

async function INSERTAR_BORRADOR(srv, sol) {
    const { Solicitudes, Posiciones, Lineas } = srv.entities;
    const nuevaID = N.uuid();
    await INSERT_ROW(Solicitudes, {
        ID: nuevaID, ebeln: sol.ebeln, estado: N.ESTADO.Borrador, clonDe_ID: sol.ID,
        periodoDesde: sol.periodoDesde, periodoHasta: sol.periodoHasta,
        identificacion: sol.identificacion, referencia: sol.referencia, observacion: sol.observacion
    });
    const posiciones = await SELECT.from(Posiciones).where({ solicitud_ID: sol.ID });
    for (const p of posiciones) {
        const nuevaPosID = N.uuid();
        await INSERT_ROW(Posiciones, { ID: nuevaPosID, solicitud_ID: nuevaID, ebelp: p.ebelp, textoBreve: p.textoBreve });
        const lineas = await SELECT.from(Lineas).where({ posicion_ID: p.ID });
        for (const l of lineas) {
            await INSERT_ROW(Lineas, {
                ID: N.uuid(), posicion_ID: nuevaPosID, ebeln: l.ebeln, ebelp: l.ebelp,
                lineaServicio: l.lineaServicio, cantidad: l.cantidad
            });
        }
    }
    return { ID: nuevaID };
}

async function INSERT_ROW(entity, row) {
    const { INSERT } = cds.ql;
    return INSERT.into(entity).entries(row);
}
