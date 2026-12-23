'use strict';

const cds = require('@sap/cds');

// Cliente S/4HANA para el servicio Z ZOS_GW_MM_HES_SRV y las CDS ZI_PurOrdSrvLine / ZI_SESSrvLine.
// Mientras SACDE no entregue el servicio real, funciona en modo mock (cds.env.sacde.s4.mock).
// Destinations: S4_PROVEEDOR (lectura de OC) y S4_COMPRADOR (simulación y creación de HES).
// En DEV, ambas usan usuario técnico. La propagación de identidad IAS → S/4HANA se configura
// después con Basis/Seguridad; el parámetro `identidad` ya viaja para que el cambio sea de configuración.

const OC_MOCK = {
    '4500000001': {
        ebeln: '4500000001',
        ekgrp: 'G01',
        proveedor: '100001',
        vigenteDesde: '2026-01-01',
        vigenteHasta: '2027-06-30',
        montoContrato: 500000,
        posiciones: [
            {
                ebelp: '00010',
                textoBreve: 'Mantenimiento mensual',
                unidadMedida: 'HS',
                precioUnitario: 150,
                lineas: [
                    { lineaServicio: '0000000010', cantidad: 100 },
                    { lineaServicio: '0000000020', cantidad: 40 }
                ]
            },
            {
                ebelp: '00020',
                textoBreve: 'Soporte especializado',
                unidadMedida: 'MES',
                precioUnitario: 2500,
                lineas: [{ lineaServicio: '0000000010', cantidad: 20 }]
            }
        ]
    },
    // EKGRP sin liberadores cargados: el envío debe bloquearse.
    '4500000002': {
        ebeln: '4500000002',
        ekgrp: 'G02',
        proveedor: '100002',
        vigenteDesde: '2026-01-01',
        vigenteHasta: '2026-12-31',
        montoContrato: 1000,
        posiciones: [
            {
                ebelp: '00010',
                textoBreve: 'Consultoría',
                unidadMedida: 'HS',
                precioUnitario: 200,
                lineas: [{ lineaServicio: '0000000010', cantidad: 50 }]
            }
        ]
    }
};

const estadoMock = {
    contador: 0,
    porReferencia: new Map(),
    fallarEn: new Set() // ebelp que fallan en simulación y creación (para pruebas)
};

function modoMock() {
    return cds.env.sacde?.s4?.mock !== false;
}

function noImplementado() {
    throw new Error('Integración S/4HANA real pendiente: servicio Z ZOS_GW_MM_HES_SRV (TODO SACDE)');
}

async function leerOC(ebeln) {
    if (!modoMock()) return noImplementado();
    const oc = OC_MOCK[ebeln];
    return oc ? structuredClone(oc) : null;
}

async function simularHES(ebeln, ebelp) {
    if (!modoMock()) return noImplementado();
    if (estadoMock.fallarEn.has(ebelp)) {
        throw new Error(`Simulación BAPI_ENTRYSHEET_CREATE fallida en posición ${ebelp} (mock)`);
    }
    return { ok: true };
}

// Reintento: consulta por referencia externa (ESSR-LBLNE) antes de crear, para no duplicar HES.
async function buscarHESPorReferencia(referencia) {
    if (!modoMock()) return noImplementado();
    return estadoMock.porReferencia.get(referencia) ?? null;
}

async function crearHES({ ebeln, ebelp, referencia, identidad }) {
    if (!modoMock()) return noImplementado();
    if (estadoMock.fallarEn.has(ebelp)) {
        throw new Error(`BAPI_ENTRYSHEET_CREATE fallida en posición ${ebelp} (mock)`);
    }
    const existente = estadoMock.porReferencia.get(referencia);
    if (existente) return existente;
    estadoMock.contador += 1;
    const hes = {
        hesNumero: String(5100000000 + estadoMock.contador),
        docMaterial: String(5000000000 + estadoMock.contador),
        ebeln,
        identidad
    };
    estadoMock.porReferencia.set(referencia, hes);
    return hes;
}

module.exports = {
    leerOC,
    simularHES,
    buscarHESPorReferencia,
    crearHES,
    _mock: estadoMock
};
