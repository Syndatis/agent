import Docker from 'dockerode';

// Export commonly used Docker image names
export const DOCKER_IMAGES = {
    PYTHON_SANDBOX: 'python:3.12-bookworm'
};

/**
 * Checks if Docker is available and running
 * @returns Promise<boolean> - True if Docker is available and running, false otherwise
 */
export async function isDockerAvailable(): Promise<boolean> {
    try {
        const docker = new Docker();
        await docker.ping();
        return true;
    } catch (error) {
        console.warn('[DockerUtils] Docker is not available or not running:', error);
        return false;
    }
}

/**
 * Checks if a Docker image exists locally
 * @param imageName - The name of the Docker image to check
 * @returns Promise<boolean> - True if the image exists, false otherwise
 */
export async function isDockerImageAvailable(imageName: string): Promise<boolean> {
    try {
        const docker = new Docker();
        await docker.getImage(imageName).inspect();
        return true;
    } catch (error) {
        console.warn(`[DockerUtils] Docker image ${imageName} is not available locally:`, error);
        return false;
    }
}
