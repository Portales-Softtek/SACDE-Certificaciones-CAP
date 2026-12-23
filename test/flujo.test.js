'use strict';

const cds = require('@sap/cds');
const path = require('path');
const { GET, POST, expect } = cds.test(path.join(__dirname, '..'));

const prov = { auth: { username: 'proveedor1', password: 'proveedor1' } };
const lib = { auth: { username: 'lib1', password: 'lib1' } };
const supl = { auth: { username: 'supl1', password: 'supl1' } };
const vencido = { auth: { username: 'vencido', password: 'vencido' } };

// Deep insert: Posiciones y Lineas son de solo lectura en ProveedorService.
async function crearBorrador(ebeln = '4500000001', posiciones = [], periodo = { periodoDesde: '2026-06-01', periodoHasta: '2026-06-30', referencia: 'Junio 2026' }) {
    const { data } = await POST('/proveedor/Solicitudes', { ebeln, ...periodo, posiciones }, prov);
    return data;
}

const posicionConLinea = (cantidad = 10) => [{
    ebelp: '00010',
    textoBreve: 'Mantenimiento',
    lineas: [{ ebeln: '4500000001', ebelp: '00010', lineaServicio: '0000000010', cantidad }]
}];

// Acciones bound sobre Solicitudes exigen If-Match (ETag de `version`).
async function accion(srv, svc, ID, nombre, body, user) {
    const actual = await GET(`/${srv}/Solicitudes(${ID})`, user);
    const headers = { 'If-Match': actual.headers.etag };
    return POST(`/${srv}/Solicitudes(${ID})/${svc}.${nombre}`, body, { ...user, headers });
}
const enviar = (ID) => accion('proveedor', 'ProveedorService', ID, 'enviar', {}, prov);
const aprobar = (ID, user) => accion('comprador', 'CompradorService', ID, 'aprobar', {}, user);
const rechazar = (ID, body, user) => accion('comprador', 'CompradorService', ID, 'rechazar', body, user);

describe('Certificación HES', () => {

    test('consulta OC muestra saldo', async () => {
        const { data } = await GET("/proveedor/consultarOC(ebeln='4500000001')", prov);
        expect(data.ekgrp).to.equal('G01');
        expect(data.posiciones).to.have.length(2);
    });

    test('envío bloqueado si el EKGRP no tiene liberadores', async () => {
        const sol = await crearBorrador('4500000002', posicionConLinea(5));
        await expect(enviar(sol.ID)).to.be.rejected;
    });

    test('flujo: enviar, suplente aprueba, HES creada y no se decide dos veces', async () => {
        const sol = await crearBorrador('4500000001', posicionConLinea(10));

        const { data: env } = await enviar(sol.ID);
        expect(env.estado).to.equal('EnRevision');
        expect(env.estadoVisible).to.equal('En revisión');

        const { data: ap } = await aprobar(sol.ID, supl);
        expect(ap.estado).to.equal('Aprobada');
        expect(ap.enNombreDe).to.equal('lib1');

        const { data: hist } = await GET(`/comprador/Historial?$filter=solicitud_ID eq ${sol.ID}`, lib);
        expect(hist.value.some(h => h.accion === 'HESCreada')).to.be.true;

        await expect(aprobar(sol.ID, lib)).to.be.rejected;
    });

    test('envío rechazado si el período está fuera de la vigencia de la OC', async () => {
        const sol = await crearBorrador('4500000001', posicionConLinea(5), { periodoDesde: '2028-01-01', periodoHasta: '2028-01-31', referencia: 'Enero 2028' });
        await expect(enviar(sol.ID)).to.be.rejected;
    });

    test('envío rechazado si la cantidad supera el saldo pendiente', async () => {
        const sol = await crearBorrador('4500000001', posicionConLinea(101));
        await expect(enviar(sol.ID)).to.be.rejected;
    });

    test('el envío calcula importe = cantidad x precio unitario', async () => {
        const sol = await crearBorrador('4500000001', posicionConLinea(10));
        await enviar(sol.ID);
        const { data } = await GET(`/comprador/Posiciones?$filter=solicitud_ID eq ${sol.ID}`, lib);
        expect(Number(data.value[0].importe)).to.equal(1500);
    });

    test('liberador vencido no puede aprobar', async () => {
        const sol = await crearBorrador('4500000001', posicionConLinea(10));
        await enviar(sol.ID);
        await expect(aprobar(sol.ID, vencido)).to.be.rejected;
    });

    test('rechazo exige motivo y cierra la solicitud', async () => {
        const sol = await crearBorrador('4500000001', posicionConLinea(10));
        await enviar(sol.ID);
        await expect(rechazar(sol.ID, {}, lib)).to.be.rejected;
        const { data } = await rechazar(sol.ID, { motivo: 'Falta detalle' }, lib);
        expect(data.estado).to.equal('Rechazada');
    });
});
