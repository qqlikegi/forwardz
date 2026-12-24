package socket

import (
	"errors"
	"strings"

	"github.com/qqlikegi/forwardz/agent/x/config"
	parser "github.com/qqlikegi/forwardz/agent/x/config/parsing/limiter"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/limiter/traffic"
	"github.com/qqlikegi/forwardz/agent/x/registry"
)

func createLimiter(req createLimiterRequest) error {
	name := strings.TrimSpace(req.Data.Name)
	if name == "" {
		return errors.New("limiter name is required")
	}
	req.Data.Name = name

	if registry.TrafficLimiterRegistry().IsRegistered(name) {
		return errors.New("limiter " + name + " already exists")
	}

	v := parser.ParseTrafficLimiter(&req.Data)

	if err := registry.TrafficLimiterRegistry().Register(name, v); err != nil {
		return errors.New("limiter " + name + " already exists")
	}

	config.OnUpdate(func(c *config.Config) error {
		c.Limiters = append(c.Limiters, &req.Data)
		return nil
	})

	return nil
}

func updateLimiter(req updateLimiterRequest) error {

	name := strings.TrimSpace(req.Limiter)

	if !registry.TrafficLimiterRegistry().IsRegistered(name) {
		return errors.New("limiter " + name + " not found")
	}

	req.Data.Name = name

	v := parser.ParseTrafficLimiter(&req.Data)

	if replacer, ok := registry.TrafficLimiterRegistry().(interface {
		Replace(name string, v traffic.TrafficLimiter)
	}); ok {
		replacer.Replace(name, v)
	} else {
		registry.TrafficLimiterRegistry().Unregister(name)
		if err := registry.TrafficLimiterRegistry().Register(name, v); err != nil {
			return errors.New("limiter " + name + " already exists")
		}
	}

	config.OnUpdate(func(c *config.Config) error {
		found := false
		for i := range c.Limiters {
			if c.Limiters[i].Name == name {
				c.Limiters[i] = &req.Data
				found = true
				break
			}
		}
		if !found {
			c.Limiters = append(c.Limiters, &req.Data)
		}
		return nil
	})

	return nil
}

func deleteLimiter(req deleteLimiterRequest) error {

	name := strings.TrimSpace(req.Limiter)

	if !registry.TrafficLimiterRegistry().IsRegistered(name) {
		return errors.New("limiter " + name + " not found")
	}
	registry.TrafficLimiterRegistry().Unregister(name)

	config.OnUpdate(func(c *config.Config) error {
		limiteres := c.Limiters
		c.Limiters = nil
		for _, s := range limiteres {
			if s.Name == name {
				continue
			}
			c.Limiters = append(c.Limiters, s)
		}
		return nil
	})

	return nil
}

type createLimiterRequest struct {
	Data config.LimiterConfig `json:"data"`
}

type updateLimiterRequest struct {
	Limiter string               `json:"limiter"`
	Data    config.LimiterConfig `json:"data"`
}

type deleteLimiterRequest struct {
	Limiter string `json:"limiter"`
}
