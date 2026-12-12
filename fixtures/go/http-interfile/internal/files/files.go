package files

import "os"

func Read(name string) ([]byte, error) {
	return os.ReadFile("uploads/" + name)
}
