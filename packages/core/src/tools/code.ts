import Docker from 'dockerode';
import { PythonShell } from 'python-shell';

import { Tool } from '../classes/LLMExecutor.js';

export const pythonExecutor: Tool = {
    name: "python_executor",
    description: `Executes Python code. Returns all messages printed to stdout. If the code throws an error, returns the error message. 
    If you want to obtain the results of any function call, make sure to print() it.`,
    parameters: [
        {
            name: "code",
            type: "string",
            description: "The Python code to execute.",
            required: true
        }
    ],
    executor: (params: Record<string, unknown>) => {
        console.log("Running Python shell, code: ", params.code);
        const { code } = params as { code: string };

        return new Promise<string>((resolve, reject) => PythonShell.runString(code, undefined).then((results: unknown[]) => {
            console.log("Python shell results: ", results);
            let res = results.join('\n').trim();
            if (res.length === 0) {
                res = "Your code executed successfully, but did not print anything. Are you sure you printed the result instead of returning it?"
            }
            resolve(res);
        }).catch((err: { message: unknown; }) => {
            console.log(`Your code threw an error. Please fix your code and try again. Please do not try to provide any fake or imagined response, but
                instead fix problems in your code and run it again: \n\n`, err.message);
            reject(err.message);
        }));
    }
};


export async function runPythonCodeInContainer(imageName: string, code: string, mountPath: string) {
    try {
        const docker = new Docker({
            socketPath: '/var/run/docker.sock',
        });

        let imageExists = true;
        try {
            await docker.getImage(imageName).inspect();
            console.log("Image found: " + imageName);
        } catch {
            console.log("Image not found, pulling: " + imageName);
            imageExists = false;
        }

        if (!imageExists) {
            await new Promise<void>((resolve, reject) => {
                docker.pull(imageName, (err: Error, stream: NodeJS.ReadableStream) => {
                    if (err) return reject(err);
                    docker.modem.followProgress(stream, (err: Error | null) => {
                        if (err) return reject(err);
                        console.log("Image pulled: " + imageName);
                        resolve();
                    });
                });
            });
        }

        return await performDockerRun(docker, imageName, code, mountPath);
    } catch (error) {
        console.error('Error running Python code:', error);
        throw error;
    }
}

async function performDockerRun(docker: Docker, imageName: string, code: string, mountPath: string) {
    const container = await docker.createContainer({
        Image: imageName,
        Cmd: ['python', '-c', code],
        Tty: false,
        HostConfig: {
            Binds: [mountPath + ':/app']
        },
        WorkingDir: '/app'
    });

    // Start the container
    await container.start();

    // Wait for the container to finish
    await container.wait();

    // Get the logs (stdout and stderr)
    const logs = await container.logs({ stdout: true, stderr: true });

    // Remove the container
    await container.remove();

    return logs;
}
