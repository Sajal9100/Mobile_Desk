/**
 * Socket.IO room names. Every authenticated socket joins its user's room and its device's room;
 * the server addresses events to a room it derived from the database, never to an id a client sent.
 */
export const userRoom = (userId: string): string => `user:${userId}`;
export const deviceRoom = (deviceId: string): string => `device:${deviceId}`;
