'use strict';

const cds = require('@sap/cds');
const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');
const { getDestination, retrieveJwt } = require('@sap-cloud-sdk/connectivity');

// Cliente S/4HANA para el servicio OData Z ZOS_GW_MM_HES_SRV importado en srv/external/.
// El servicio expone entidades de solo lectura:
//   - ZC_HES_PurOrd / ZC_HES_POLine: órdenes de compra y líneas certificables con saldo.
//   - ZC_HES_EntrySheet: hojas de entrada de servicio creadas (búsqueda por referencia externa).
// La creación/simulación de HES requiere BAPI_ENTRYSHEET_CREATE (US-C16), que no forma parte
// de este servicio OData; mientras SACDE no la exponga, esas operaciones usan mocks o fallan
// según la configuración cds.env.sacde.s4.mock.

const SERVICE_PATH = '/sap/opu/odata/sap/ZOS_GW_MM_HES_SRV';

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

function usarMock(mensaje) {
    if (mensaje) cds.log('s4').warn(`S/4 real no disponible (${mensaje}); usando mock.`);
    return true;
}

async function destination() {
    const name = cds.env.requires?.S4_PROVEEDOR?.destination || 'S4X_PP';
    const req = cds.context?.http?.req;
    const dest = await getDestination({
        destinationName: name,
        jwt: req && retrieveJwt(req)
    });
    if (!dest) throw new Error(`Destination ${name} no encontrada`);
    return dest;
}

function errorDestino(e) {
    const msg = e.message || '';
    if (msg.includes('lame referral') || msg.includes('no such host') || msg.includes('getaddrinfo') || msg.includes('ENOTFOUND')) {
        const host = msg.match(/lookup\s+(\S+)/)?.[1] || msg.match(/ENOTFOUND\s+(\S+)/)?.[1] || '';
        return new Error(
            `La destination S/4 (${cds.env.requires?.S4_PROVEEDOR?.destination || 'S4X_BASIC'}) ` +
            `apunta a un host no resoluble${host ? ` (${host})` : ''}. ` +
            `Revise la URL en el BTP cockpit / Destination Service y reemplace cualquier placeholder tipo "example.com".`
        );
    }
    return e;
}

function odataDate(v) {
    if (!v) return null;
    if (typeof v === 'string' && v.startsWith('/Date(')) {
        const ts = parseInt(v.replace(/[^0-9-]/g, ''), 10);
        return new Date(ts).toISOString().slice(0, 10);
    }
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    // YYYY-MM-DD... o DD.MM.YYYY
    if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
    return v;
}

function cantidadOC(desdeOData) {
    return Number(desdeOData?.OrderedQuantity ?? 0);
}

function mapLinea(line) {
    return {
        lineaServicio: String(line.ServiceLine || '').padStart(10, '0'),
        cantidad: cantidadOC(line)
    };
}

function mapPosicion(lines) {
    const first = lines[0];
    const byLine = new Map();
    for (const l of lines) {
        const key = String(l.ServiceLine || '').padStart(10, '0');
        if (!byLine.has(key)) byLine.set(key, l);
    }
    return {
        ebelp: first.PurchaseOrderItem,
        textoBreve: first.PurchaseOrderItemText || '',
        unidadMedida: first.QuantityUnit || '',
        precioUnitario: Number(first.GrossPrice || 0),
        lineas: [...byLine.values()].map(mapLinea)
    };
}

async function leerOC(ebeln) {
    if (modoMock()) return OC_MOCK[ebeln] ? structuredClone(OC_MOCK[ebeln]) : null;

    try {
        const dest = await destination();
        const res = await executeHttpRequest(dest, {
            method: 'GET',
            url: `${SERVICE_PATH}/ZC_HES_PurOrd('${ebeln}')?$expand=to_Lines`,
            params: { $format: 'json' }
        });
        const po = res.data?.d;
        if (!po) return null;

        const lines = Array.isArray(po.to_Lines?.results) ? po.to_Lines.results : [];
        const byPos = new Map();
        for (const l of lines) {
            const key = l.PurchaseOrderItem;
            if (!byPos.has(key)) byPos.set(key, []);
            byPos.get(key).push(l);
        }

        return {
            ebeln: po.PurchaseOrder,
            ekgrp: po.PurchasingGroup,
            proveedor: po.Supplier,
            vigenteDesde: odataDate(po.ValidityStartDate),
            vigenteHasta: odataDate(po.ValidityEndDate),
            montoContrato: Number(po.NetAmount || 0),
            posiciones: [...byPos.values()].map(mapPosicion)
        };
    } catch (e) {
        if (e.response?.status === 404) return null;
        const err = errorDestino(e);
        cds.log('s4').error('Error leyendo OC de S/4:', err.message);
        throw err;
    }
}

async function simularHES(ebeln, ebelp) {
    if (modoMock() || usarMock('simulación no expuesta en OData')) {
        if (estadoMock.fallarEn.has(ebelp)) {
            throw new Error(`Simulación BAPI_ENTRYSHEET_CREATE fallida en posición ${ebelp} (mock)`);
        }
        return { ok: true };
    }
}

async function buscarHESPorReferencia(referencia) {
    if (modoMock()) return estadoMock.porReferencia.get(referencia) ?? null;

    try {
        const dest = await destination();
        const res = await executeHttpRequest(dest, {
            method: 'GET',
            url: `${SERVICE_PATH}/ZC_HES_EntrySheet`,
            params: {
                $filter: `ExternalReference eq '${referencia}'`,
                $format: 'json',
                $top: 1
            }
        });
        const results = res.data?.d?.results || [];
        if (!results.length) return null;
        const es = results[0];
        return {
            hesNumero: es.ServiceEntrySheet,
            docMaterial: es.MaterialDocument,
            ebeln: es.PurchaseOrder
        };
    } catch (e) {
        const err = errorDestino(e);
        cds.log('s4').error('Error buscando HES en S/4:', err.message);
        throw err;
    }
}

async function crearHES({ ebeln, ebelp, referencia, identidad }) {
    if (modoMock() || usarMock('creación no expuesta en OData')) {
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
}

module.exports = {
    leerOC,
    simularHES,
    buscarHESPorReferencia,
    crearHES,
    _mock: estadoMock
};
