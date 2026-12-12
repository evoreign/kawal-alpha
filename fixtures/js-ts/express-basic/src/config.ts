export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://localhost/app',
  uploadDir: '/var/app/uploads',
};

export const JWT_SIGNING_SECRET = 'kawal-test-Qx7mPfNsHdBjYcGeKzTvLrWa';
