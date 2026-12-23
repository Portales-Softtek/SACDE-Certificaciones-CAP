namespace sacde.hes;

using { cuid, managed } from '@sap/cds/common';

type Estado : String(20) enum {
    Borrador;
    EnRevision;
    Procesando;
    ErrorSAP;
    Aprobada;
    Rechazada;
};

// Liberadores por grupo de compras (EKGRP). Titular o suplente con vigencia por fecha.
entity Liberadores : cuid {
    ekgrp      : String(4)   not null;
    usuario    : String(255) not null;   // usuario IAS
    rol        : String(10)  not null enum { Titular; Suplente; };
    titular    : String(255);            // para suplentes: usuario titular que reemplaza
    desde      : Date        not null;
    hasta      : Date        not null;
    usuarioSAP : String(12);             // obligatorio para propagación de identidad (validar al cargar)
}

entity Solicitudes : cuid, managed {
    numero        : String(10);          // ESSR-LBLNE = numero + '-' + ebelp (16 car.)
    ebeln         : String(10)  not null;
    ekgrp         : String(4);
    proveedor     : String(20);
    estado        : Estado      not null default 'Borrador';
    version       : Integer     @odata.etag default 1;
    decididoPor   : String(255);
    enNombreDe    : String(255);
    motivoRechazo : String(500);
    errorSAP      : String(500);
    periodoDesde  : Date;                 // inicio del período certificado (dentro de la vigencia de la OC)
    periodoHasta  : Date;
    identificacion : String(40);          // US-C07: identificación obligatoria (texto breve de la HES, por ejemplo "Noviembre 2026")
    referencia    : String(40);           // referencia opcional
    observacion   : String(500);          // texto libre opcional
    clonDe        : Association to Solicitudes;
    posiciones    : Composition of many Posiciones on posiciones.solicitud = $self;
    historial     : Composition of many Historial on historial.solicitud = $self;
}

entity Posiciones : cuid {
    solicitud   : Association to Solicitudes not null;
    ebelp       : String(5)  not null;
    textoBreve  : String(40);
    unidadMedida   : String(3);           // MES (meses) u HS (horas), tomada de la OC
    precioUnitario : Decimal(13,2);       // tomado de la OC
    importe        : Decimal(15,2);       // cantidad a certificar x precio unitario (calculado en servidor)
    hesNumero   : String(10);           // idempotencia por posición
    docMaterial : String(10);
    lineas      : Composition of many Lineas on lineas.posicion = $self;
}

// Cantidad certificada por línea de servicio (granularidad de la Estimación).
entity Lineas : cuid {
    posicion      : Association to Posiciones not null;
    ebeln         : String(10) not null;
    ebelp         : String(5)  not null;
    lineaServicio : String(10) not null;
    cantidad      : Decimal(13,3) not null;
}

entity Historial : cuid {
    solicitud  : Association to Solicitudes not null;
    fecha      : Timestamp not null;
    accion     : String(30) not null;
    usuario    : String(255);
    enNombreDe : String(255);
    detalle    : String(500);
}
