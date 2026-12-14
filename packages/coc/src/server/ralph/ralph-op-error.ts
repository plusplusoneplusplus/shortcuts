/** A Ralph session op refused with the HTTP status its REST route used to send (400, 404, 409, 500). */
export class RalphOpError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
        this.name = 'RalphOpError';
    }
}
