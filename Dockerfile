#stage 1[dependencies stage] of loading all dependencies
FROM node:26-alpine AS deps
#take an existing image of node:26 runing on alpine linux and name it as deps.
WORKDIR /app
#set cwd as app
COPY package*.json ./
#copy all package.json and package-lock.json
RUN npm ci 
#npm ci allows to install all the dependencies and devdependicies


#stage 2[build stage] with fresh image again and copying all dependecies from deps stage and having our own source files 
FROM node:26-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
#copy from deps stage from source dir /app/node_modules into the destination dir ./node_modules

#copy these files from source to destination[cwd].
COPY package*.json ./
COPY tsconfig.json ./
COPY src ./src

RUN npm run build
#here actually the above command is responsible for compiling all our .ts into .js. so all our .ts files gets compiled into .js and stores in /dist in the form of .js. and in the final docker image we dont need all those .ts source files. we only need /dist .js fiiles.

#stage 3[runtime stage]
FROM node:26-alpine AS runtime
WORKDIR /app
COPY package*.json ./
#now in the runtime stage we dont need dev depenedecies.
RUN npm ci --omit=dev

#now copy the compiled /dist into this stage
COPY --from=build /app/dist ./dist
COPY migrations ./migrations

USER node
#mark the user as node[provided in official node image] and not as root

CMD ["node", "dist/server.js"]