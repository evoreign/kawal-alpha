import express from 'express';

import { config } from './config';
import { files } from './routes/files';
import { proxy } from './routes/proxy';
import { tools } from './routes/tools';
import { users } from './routes/users';

const app = express();
app.use(express.json());
app.use(users);
app.use(files);
app.use(tools);
app.use(proxy);

app.listen(config.port);
