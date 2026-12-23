using { sacde.hes as db } from '../db/schema';

@path: '/comprador'
@requires: 'Aprobador'
service CompradorService {

    // Bandeja: consulta de solicitudes EnRevision filtrada por grupos de compras del liberador.
    @readonly
    entity Bandeja as projection on db.Solicitudes where estado = 'EnRevision';

    @readonly
    @cds.redirection.target
    entity Solicitudes as projection on db.Solicitudes actions {
        action aprobar() returns Solicitudes;
        action rechazar(motivo : String(500)) returns Solicitudes;
        @requires: 'CertSoporte'
        action reprocesar() returns Solicitudes;
    };

    @readonly entity Posiciones as projection on db.Posiciones;
    @readonly entity Lineas as projection on db.Lineas;
    @readonly entity Historial as projection on db.Historial;

    @readonly
    @requires: 'CertSoporte'
    entity Liberadores as projection on db.Liberadores;
}
