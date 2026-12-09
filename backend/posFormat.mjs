// posFormat.mjs — formato de montos para mensajes al usuario (sin dependencias, evita ciclos).
export const pesos = (n) => `$ ${n.toLocaleString('es-AR', { maximumFractionDigits: 2 })}`;
