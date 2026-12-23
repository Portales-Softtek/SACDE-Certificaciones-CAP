using { sacde.hes as db } from '../db/schema';

@path: '/proveedor'
@requires: 'Proveedor'
service ProveedorService {

    type OCLinea {
        lineaServicio  : String(10);
        cantidadOC     : Decimal(13,3);
        saldoDisponible: Decimal(13,3);
    }

    type OCPosicion {
        ebelp      : String(5);
        textoBreve : String(40);
        unidadMedida  : String(3);
        precioUnitario: Decimal(13,2);
        lineas     : many OCLinea;
    }

    type OrdenCompra {
        ebeln     : String(10);
        ekgrp     : String(4);
        proveedor : String(20);
        vigenteDesde : Date;
        vigenteHasta : Date;
        montoContrato: Decimal(15,2);
        montoDisponible: Decimal(15,2);
        posiciones: many OCPosicion;
    }

    // Vista del proveedor: estadoVisible muestra Procesando y ErrorSAP como "En revisión".
    entity Solicitudes as projection on db.Solicitudes {
        *,
        virtual estadoVisible : String(20)
    } actions {
        action enviar() returns Solicitudes;
        action clonar() returns Solicitudes;
    };

    @readonly entity Posiciones as projection on db.Posiciones;
    @readonly entity Lineas as projection on db.Lineas;

    function consultarOC(ebeln : String(10)) returns OrdenCompra;
}
